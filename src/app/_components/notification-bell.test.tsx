// @vitest-environment jsdom
import {
  act,
  cleanup,
  fireEvent,
  render,
  screen,
  waitFor,
} from "@testing-library/react";
import { QueryClientProvider } from "@tanstack/react-query";
import { afterEach, beforeEach, expect, it, vi } from "vitest";
import { NextIntlClientProvider } from "next-intl";
import { createQueryClient } from "~/trpc/query-client";
import en from "../../../messages/en.json";
import zh from "../../../messages/zh.json";
import { NotificationBell } from "./notification-bell";
const mocks = vi.hoisted(() => ({
  realQueries: false,
  rejectUnreadRefetchOnce: false,
  holdListFetch: null as null | (() => Promise<unknown>),
  listError: null as null | { message: string; data?: { code: string } },
  unreadError: null as null | { message: string; data?: { code: string } },
  listFetches: vi.fn(),
  unreadFetches: vi.fn(),
  totalUnreadFetches: vi.fn(),
  listOptions: vi.fn(),
  unreadOptions: vi.fn(),
  totalUnreadOptions: vi.fn(),
  list: vi.fn(),
  count: 2,
  totalCount: 2,
  totalError: null as null | { message: string; data?: { code: string } },
  refetch: vi.fn(),
  allSuccess: undefined as undefined | (() => Promise<void>),
  allSettled: undefined as undefined | (() => void),
  mark: vi.fn(),
  markSettled: undefined as
    | undefined
    | ((_data?: unknown, _error?: unknown, variables?: { id: string }) => void),
  markReset: vi.fn(),
  markError: null as null | { message: string; data?: { code: string } },
  all: vi.fn(),
  allReset: vi.fn(),
  allError: null as null | { message: string; data?: { code: string } },
  invalidate: vi.fn(),
  clearFallback: null as null | (() => void),
}));
vi.mock("~/trpc/react", async () => {
  const { useContext } = await import("react");
  const { QueryClient, QueryClientContext, useQuery } =
    await import("@tanstack/react-query");
  const fallbackClient = new QueryClient();
  mocks.clearFallback = () => fallbackClient.clear();
  return {
    api: {
      useUtils: () => ({
        notification: {
          list: { invalidate: mocks.invalidate },
          unreadCount: { invalidate: mocks.invalidate },
        },
      }),
      notification: {
        list: {
          useQuery: (_input?: undefined, options?: { enabled?: boolean }) => {
            mocks.listOptions(options);
            const client = useContext(QueryClientContext) ?? fallbackClient;
            const live = useQuery(
              {
                queryKey: [["notification", "list"], { type: "query" }],
                queryFn: async () => {
                  mocks.listFetches();
                  if (mocks.holdListFetch) {
                    const pending = mocks.holdListFetch;
                    mocks.holdListFetch = null;
                    return pending();
                  }
                  if (mocks.listError) {
                    throw Object.assign(
                      new Error(mocks.listError.message),
                      mocks.listError,
                    );
                  }
                  return [
                    {
                      id: "private-notice",
                      event: null,
                      context: null,
                      title: "Private notification heading",
                      body: "Private notification body",
                      link: null,
                      createdAt: new Date("2026-10-13T03:00:00Z"),
                      readAt: null,
                    },
                  ];
                },
                enabled: mocks.realQueries && options?.enabled !== false,
                retry: false,
              },
              client,
            );
            if (mocks.realQueries) return live;
            return mocks.list() as unknown;
          },
        },
        unreadCount: {
          useQuery: (
            input?: { includeMuted?: boolean },
            options?: { enabled?: boolean },
          ) => {
            if (input?.includeMuted) mocks.totalUnreadOptions(options);
            else mocks.unreadOptions(options);
            const client = useContext(QueryClientContext) ?? fallbackClient;
            const live = useQuery(
              {
                queryKey: input
                  ? [["notification", "unreadCount"], { input, type: "query" }]
                  : [["notification", "unreadCount"], { type: "query" }],
                queryFn: async () => {
                  if (input?.includeMuted) {
                    mocks.totalUnreadFetches();
                    if (mocks.totalError) {
                      throw Object.assign(
                        new Error(mocks.totalError.message),
                        mocks.totalError,
                      );
                    }
                    return mocks.totalCount;
                  }
                  mocks.unreadFetches();
                  if (mocks.unreadError) {
                    throw Object.assign(
                      new Error(mocks.unreadError.message),
                      mocks.unreadError,
                    );
                  }
                  return mocks.count;
                },
                enabled: mocks.realQueries && options?.enabled !== false,
                retry: false,
              },
              client,
            );
            if (mocks.realQueries) {
              return {
                ...live,
                refetch: (...args: Parameters<typeof live.refetch>) => {
                  if (!input?.includeMuted && mocks.rejectUnreadRefetchOnce) {
                    mocks.rejectUnreadRefetchOnce = false;
                    return Promise.reject(
                      new Error("Simulated unread refetch rejection"),
                    );
                  }
                  return live.refetch(...args);
                },
              };
            }
            return {
              data: input?.includeMuted ? mocks.totalCount : mocks.count,
              error: input?.includeMuted ? mocks.totalError : mocks.unreadError,
              refetch: mocks.refetch,
            };
          },
        },
        markRead: {
          useMutation: (options?: {
            onSuccess?: () => Promise<void>;
            onSettled?: (
              data: unknown,
              error: unknown,
              variables?: { id: string },
            ) => void;
          }) => {
            mocks.markSettled = options?.onSettled;
            return {
              mutate: mocks.mark,
              reset: mocks.markReset,
              error: mocks.markError,
            };
          },
        },
        markAllRead: {
          useMutation: (options: {
            onSuccess: () => Promise<void>;
            onSettled?: () => void;
          }) => {
            mocks.allSuccess = options.onSuccess;
            mocks.allSettled = options.onSettled;
            return {
              mutate: mocks.all,
              reset: mocks.allReset,
              error: mocks.allError,
            };
          },
        },
      },
    },
  };
});
vi.mock("next/link", () => ({
  default: ({
    children,
    onNavigate: _onNavigate,
    scroll,
    prefetch,
    ...props
  }: React.ComponentProps<"a"> & {
    onNavigate?: unknown;
    scroll?: boolean;
    prefetch?: boolean;
  }) => (
    <a
      {...props}
      data-default-scroll={scroll === false ? "disabled" : "normal"}
      data-prefetch={prefetch === false ? "false" : "default"}
    >
      {children}
    </a>
  ),
}));
function openBell(container: HTMLElement) {
  const details = container.querySelector("details")!;
  details.open = true;
  fireEvent(details, new Event("toggle"));
}
function closeBell(container: HTMLElement) {
  const details = container.querySelector("details")!;
  details.open = false;
  fireEvent(details, new Event("toggle"));
}
let activeQueryClient: ReturnType<typeof createQueryClient> | null = null;
beforeEach(() => {
  vi.resetAllMocks();
  mocks.realQueries = false;
  mocks.rejectUnreadRefetchOnce = false;
  mocks.holdListFetch = null;
  mocks.listError = null;
  mocks.unreadError = null;
  mocks.count = 2;
  mocks.totalCount = 2;
  mocks.totalError = null;
  mocks.markError = null;
  mocks.allError = null;
  mocks.list.mockReturnValue({
    data: [
      {
        id: "new",
        event: "tutor_application_pending",
        context: { body: "Private body" },
        title: "Old literal title",
        body: "Fiona Example submitted a tutor application.",
        link: "/admin/applications",
        createdAt: new Date("2026-10-13T03:00:00Z"),
        readAt: null,
      },
      {
        id: "legacy",
        event: null,
        context: null,
        title: "Retained legacy notice",
        body: "Readable original notice",
        link: null,
        createdAt: new Date("2026-10-12T03:00:00Z"),
        readAt: new Date(),
      },
    ],
  });
});
afterEach(() => {
  cleanup();
  activeQueryClient?.clear();
  activeQueryClient = null;
  mocks.clearFallback?.();
});
it("blocks writes when the total unread read fails and hides cached notices on its access denial", () => {
  mocks.totalError = { message: "Read failed" };
  const wrap = () => (
    <NextIntlClientProvider locale="en" messages={en} timeZone="Asia/Shanghai">
      <NotificationBell />
    </NextIntlClientProvider>
  );
  const view = render(wrap());
  openBell(view.container);
  expect(
    screen.getByRole<HTMLButtonElement>("button", {
      name: en.components.notifications.markAllRead,
    }).disabled,
  ).toBe(true);
  mocks.totalError = { message: "Denied", data: { code: "FORBIDDEN" } };
  view.rerender(wrap());
  expect(
    screen.queryByText("Fiona Example submitted a tutor application."),
  ).toBeNull();
  expect(
    screen.queryByRole("button", {
      name: en.components.notifications.markAllRead,
    }),
  ).toBeNull();
  expect(mocks.all).not.toHaveBeenCalled();
});
it("keeps mark-all available for muted unread notices older than the visible thirty and invalidates every count", async () => {
  mocks.count = 0;
  mocks.totalCount = 1;
  mocks.list.mockReturnValue({
    data: Array.from({ length: 30 }, (_, index) => ({
      id: `read-${index}`,
      title: `Read notice ${index}`,
      event: null,
      context: null,
      body: null,
      link: null,
      createdAt: new Date(),
      readAt: new Date(),
    })),
  });
  const { container } = render(
    <NextIntlClientProvider locale="en" messages={en} timeZone="Asia/Shanghai">
      <NotificationBell />
    </NextIntlClientProvider>,
  );
  expect(container.querySelector(".bg-red-700")).toBeNull();
  fireEvent.click(
    screen.getByRole("button", {
      name: en.components.notifications.markAllRead,
    }),
  );
  expect(mocks.all).toHaveBeenCalledOnce();
  await mocks.allSuccess!();
  expect(mocks.invalidate).toHaveBeenCalledTimes(2);
  expect(mocks.invalidate).toHaveBeenCalledWith();
});
it("retains muted unread notices and mark-all-read when the badge is zero", () => {
  mocks.count = 0;
  render(
    <NextIntlClientProvider locale="en" messages={en} timeZone="Asia/Shanghai">
      <NotificationBell />
    </NextIntlClientProvider>,
  );
  expect(
    screen.getByText("Fiona Example submitted a tutor application."),
  ).toBeTruthy();
  fireEvent.click(
    screen.getByRole("button", {
      name: en.components.notifications.markAllRead,
    }),
  );
  expect(mocks.all).toHaveBeenCalledOnce();
  expect(
    screen
      .getByRole("link", { name: en.notificationPreferences.manage })
      .getAttribute("href"),
  ).toBe("/my-account#notification-preferences");
});
it.each(["en", "zh"] as const)(
  "shows the recorded %s assignment detail as text and preserves navigation",
  (locale) => {
    const detail = {
      en: "Proposed assignment: Emma <Example> to Alice Example for Mathematics. Not yet applied.",
      zh: "分配提案：将 Emma <Example> 分配给数学辅导伙伴 Alice Example。尚未应用。",
    };
    mocks.list.mockReturnValue({
      data: [
        {
          id: "specific",
          event: "management_review_pending",
          context: { inAppDetail: detail },
          title: "Old heading",
          body: "New assignment",
          link: "/admin/approvals?request=specific",
          createdAt: new Date(),
          readAt: null,
        },
      ],
    });
    const { container } = render(
      <NextIntlClientProvider
        locale={locale}
        messages={locale === "zh" ? zh : en}
        timeZone="Asia/Shanghai"
      >
        <NotificationBell />
      </NextIntlClientProvider>,
    );
    const body = screen.getByText(detail[locale]);
    expect(body.className).toContain("break-words");
    expect(container.querySelector("example")).toBeNull();
    expect(screen.queryByText("New assignment")).toBeNull();
    expect(body.closest("a")?.getAttribute("href")).toBe(
      "/admin/approvals?request=specific",
    );
    fireEvent.click(body);
    expect(mocks.mark).toHaveBeenCalledWith({ id: "specific" });
  },
);
it.each([
  ["/admin/requests#request-survey-abc123", "disabled"],
  ["/admin/requests#request-signup-abc123", "disabled"],
  ["/admin/applications#application-abc123", "disabled"],
  ["/admin/applications", "normal"],
  ["https://external.example/admin/requests#request-survey-abc123", "normal"],
])(
  "delegates only validated record arrivals to the committed page scroller: %s",
  (link, expected) => {
    mocks.list.mockReturnValue({
      data: [
        {
          id: "record",
          event: null,
          context: null,
          title: "Exact record",
          body: null,
          link,
          createdAt: new Date(),
          readAt: null,
        },
      ],
    });
    render(
      <NextIntlClientProvider
        locale="en"
        messages={en}
        timeZone="Asia/Shanghai"
      >
        <NotificationBell />
      </NextIntlClientProvider>,
    );
    const target = screen.getByText("Exact record").closest("a")!;
    expect(target.getAttribute("data-default-scroll")).toBe(expected);
    expect(target.getAttribute("href")).toBe(link);
    fireEvent.click(target);
    expect(mocks.mark).toHaveBeenCalledWith({ id: "record" });
  },
);
it.each(["en", "zh"] as const)(
  "renders localized %s event copy and keeps old notices readable",
  (locale) => {
    const messages = locale === "zh" ? zh : en;
    render(
      <NextIntlClientProvider
        locale={locale}
        messages={messages}
        timeZone="Asia/Shanghai"
      >
        <NotificationBell />
      </NextIntlClientProvider>,
    );
    fireEvent.click(
      screen.getByLabelText(
        messages.components.notifications.unreadLabel
          .replace("{title}", messages.components.notifications.title)
          .replace("{count}", "2"),
      ),
    );
    expect(
      screen.getByText(
        messages.notificationEvents.tutor_application_pending.title,
      ),
    ).toBeTruthy();
    expect(
      screen.getByText("Fiona Example submitted a tutor application."),
    ).toBeTruthy();
    expect(screen.getByText("Retained legacy notice")).toBeTruthy();
    expect(screen.getByText("Readable original notice")).toBeTruthy();
    expect(screen.queryByText("Private body")).toBeNull();
    fireEvent.click(screen.getByText("Retained legacy notice"));
    expect(mocks.mark).not.toHaveBeenCalled();
    fireEvent.click(
      screen.getByText(
        messages.notificationEvents.tutor_application_pending.title,
      ),
    );
    expect(mocks.mark).toHaveBeenCalledWith({ id: "new" });
    act(() => {
      mocks.markSettled?.(undefined, null, { id: "new" });
    });
    fireEvent.click(
      screen.getByRole("button", {
        name: messages.components.notifications.markAllRead,
      }),
    );
    expect(mocks.all).toHaveBeenCalledTimes(1);
  },
);

it("sets explicit type=button on notification actions and makes the scrollable list keyboard-focusable", () => {
  mocks.list.mockReturnValue({
    data: [
      {
        id: "unread-no-link",
        event: null,
        context: null,
        title: "Linkless unread notice",
        body: "Tap to mark read",
        link: null,
        createdAt: new Date("2026-10-13T03:00:00Z"),
        readAt: null,
      },
    ],
  });
  render(
    <NextIntlClientProvider locale="en" messages={en} timeZone="Asia/Shanghai">
      <NotificationBell />
    </NextIntlClientProvider>,
  );

  const markAllBtn = screen.getByRole<HTMLButtonElement>("button", {
    name: en.components.notifications.markAllRead,
  });
  expect(markAllBtn.getAttribute("type")).toBe("button");

  const unreadItemBtn = screen
    .getByText("Linkless unread notice")
    .closest("button")!;
  expect(unreadItemBtn.getAttribute("type")).toBe("button");

  const list = screen.getByRole("list", {
    name: en.components.notifications.title,
  });
  expect(list.getAttribute("tabindex")).toBe("0");
  expect(list.className).toContain("focus-visible:ring-focus-ring");
  expect(list.className).toContain("focus-visible:ring-2");
  expect(list.className).toContain("focus-visible:ring-inset");
  expect(list.className).toContain("focus-visible:outline-hidden");
  expect(list.className).toContain(
    "forced-colors:focus-visible:-outline-offset-2",
  );
});

it.each(["list", "unread", "totalUnread"] as const)(
  "gates all notification queries, evicts caches without auto-refetching on %s denial, and recovers on explicit Retry",
  async (deniedSource) => {
    mocks.realQueries = true;
    const queryClient = createQueryClient();
    activeQueryClient = queryClient;
    const defaults = queryClient.getDefaultOptions();
    queryClient.setDefaultOptions({
      ...defaults,
      queries: { ...defaults.queries, retry: false },
    });
    const wrap = (tick = 0) => (
      <QueryClientProvider client={queryClient}>
        <NextIntlClientProvider
          locale="en"
          messages={en}
          timeZone="Asia/Shanghai"
        >
          <div data-tick={tick}>
            <NotificationBell />
          </div>
        </NextIntlClientProvider>
      </QueryClientProvider>
    );
    const view = render(wrap(0));
    await waitFor(() => expect(mocks.unreadFetches).toHaveBeenCalledTimes(1));
    expect(mocks.listFetches).not.toHaveBeenCalled();
    expect(mocks.totalUnreadFetches).not.toHaveBeenCalled();
    expect(mocks.listOptions).toHaveBeenLastCalledWith({ enabled: false });
    expect(mocks.totalUnreadOptions).toHaveBeenLastCalledWith({
      enabled: false,
    });
    expect(mocks.unreadOptions).toHaveBeenLastCalledWith({ enabled: true });

    openBell(view.container);
    await screen.findByText("Private notification heading");
    expect(mocks.listFetches).toHaveBeenCalledTimes(1);
    expect(mocks.unreadFetches).toHaveBeenCalledTimes(1);
    expect(mocks.totalUnreadFetches).toHaveBeenCalledTimes(1);

    const denial = {
      message: "Denied",
      data: { code: deniedSource === "unread" ? "UNAUTHORIZED" : "FORBIDDEN" },
    };
    if (deniedSource === "list") mocks.listError = denial;
    else if (deniedSource === "unread") mocks.unreadError = denial;
    else mocks.totalError = denial;

    await act(async () => {
      await queryClient.refetchQueries({
        queryKey:
          deniedSource === "list"
            ? [["notification", "list"]]
            : [["notification", "unreadCount"]],
        exact: false,
      });
    });

    await screen.findByText(en.participantRecovery.accessDenied);
    expect(screen.queryByText("Private notification heading")).toBeNull();
    expect(mocks.listOptions).toHaveBeenLastCalledWith({ enabled: false });
    expect(mocks.unreadOptions).toHaveBeenLastCalledWith({ enabled: false });
    expect(mocks.totalUnreadOptions).toHaveBeenLastCalledWith({
      enabled: false,
    });
    for (const key of [
      [["notification", "list"]],
      [["notification", "unreadCount"]],
    ]) {
      expect(
        queryClient
          .getQueryCache()
          .findAll({ queryKey: key, exact: false })
          .filter((entry) => entry.state.data !== undefined),
      ).toHaveLength(0);
    }

    const listFetchesAtDenial = mocks.listFetches.mock.calls.length;
    const unreadFetchesAtDenial = mocks.unreadFetches.mock.calls.length;
    const totalFetchesAtDenial = mocks.totalUnreadFetches.mock.calls.length;

    // Parent re-renders while denied must not rebuild/auto-fetch evicted queries.
    mocks.listError = null;
    mocks.unreadError = null;
    mocks.totalError = null;
    view.rerender(wrap(1));
    view.rerender(wrap(2));
    await waitFor(() => expect(queryClient.isFetching()).toBe(0));
    expect(mocks.listFetches).toHaveBeenCalledTimes(listFetchesAtDenial);
    expect(mocks.unreadFetches).toHaveBeenCalledTimes(unreadFetchesAtDenial);
    expect(mocks.totalUnreadFetches).toHaveBeenCalledTimes(
      totalFetchesAtDenial,
    );
    expect(screen.getByText(en.participantRecovery.accessDenied)).toBeTruthy();

    // Transport failure on Retry keeps the bound denial latched.
    mocks.listError = { message: "Offline" };
    mocks.unreadError = { message: "Offline" };
    mocks.totalError = { message: "Offline" };
    fireEvent.click(screen.getByRole("button", { name: en.uiPatterns.retry }));
    await waitFor(() => expect(queryClient.isFetching()).toBe(0));
    expect(screen.getByText(en.participantRecovery.accessDenied)).toBeTruthy();
    expect(screen.queryByText("Private notification heading")).toBeNull();

    // Explicit Retry once authorized restores notices and re-enables all queries.
    mocks.listError = null;
    mocks.unreadError = null;
    mocks.totalError = null;
    fireEvent.click(screen.getByRole("button", { name: en.uiPatterns.retry }));
    await screen.findByText("Private notification heading");
    expect(mocks.listOptions).toHaveBeenLastCalledWith({ enabled: true });
    expect(mocks.unreadOptions).toHaveBeenLastCalledWith({ enabled: true });
    expect(mocks.totalUnreadOptions).toHaveBeenLastCalledWith({
      enabled: true,
    });
  },
);

it("gives the unread count pill WHCM boundary classes and resets sibling mutations before mutating", () => {
  mocks.list.mockReturnValue({
    data: [
      {
        id: "unread-link",
        event: null,
        context: null,
        title: "Linked unread notice",
        body: null,
        link: "/admin/applications",
        createdAt: new Date("2026-10-13T03:00:00Z"),
        readAt: null,
      },
      {
        id: "unread-btn",
        event: null,
        context: null,
        title: "Button unread notice",
        body: null,
        link: null,
        createdAt: new Date("2026-10-13T03:00:00Z"),
        readAt: null,
      },
    ],
  });
  const { container } = render(
    <NextIntlClientProvider locale="en" messages={en} timeZone="Asia/Shanghai">
      <NotificationBell />
    </NextIntlClientProvider>,
  );

  const badge = container.querySelector(".bg-red-700")!;
  expect(badge).toBeTruthy();
  expect(badge.getAttribute("aria-hidden")).toBe("true");
  expect(badge.className).toContain("pointer-events-none");
  expect(container.querySelector("summary .bg-red-700")).toBeNull();
  expect(badge.className).toContain("border");
  expect(badge.className).toContain("border-transparent");
  expect(badge.className).toContain("forced-colors:border-[CanvasText]");
  expect(badge.className).toContain("forced-colors:bg-[Highlight]");
  expect(badge.className).toContain("forced-colors:text-[HighlightText]");

  fireEvent.click(
    screen.getByRole("button", {
      name: en.components.notifications.markAllRead,
    }),
  );
  expect(mocks.markReset).toHaveBeenCalledTimes(1);
  expect(mocks.all).toHaveBeenCalledTimes(1);
  expect(mocks.markReset.mock.invocationCallOrder[0]).toBeLessThan(
    mocks.all.mock.invocationCallOrder[0]!,
  );
  act(() => {
    mocks.allSettled?.();
  });

  fireEvent.click(screen.getByText("Linked unread notice"));
  expect(mocks.allReset).toHaveBeenCalledTimes(1);
  expect(mocks.mark).toHaveBeenCalledWith({ id: "unread-link" });
  expect(mocks.allReset.mock.invocationCallOrder[0]).toBeLessThan(
    mocks.mark.mock.invocationCallOrder[0]!,
  );
  act(() => {
    mocks.markSettled?.(undefined, null, { id: "unread-link" });
  });

  fireEvent.click(screen.getByText("Button unread notice"));
  expect(mocks.allReset).toHaveBeenCalledTimes(2);
  expect(mocks.mark).toHaveBeenCalledWith({ id: "unread-btn" });
});

it("projects pending read state locally with synchronous shared admission and retains focus when unread controls unmount", () => {
  mocks.list.mockReturnValue({
    data: [
      {
        id: "unread-linkless",
        event: null,
        context: null,
        title: "Linkless unread",
        body: null,
        link: null,
        createdAt: new Date("2026-10-13T03:00:00Z"),
        readAt: null,
      },
      {
        id: "unread-second",
        event: null,
        context: null,
        title: "Second unread",
        body: null,
        link: null,
        createdAt: new Date("2026-10-13T02:00:00Z"),
        readAt: null,
      },
    ],
  });
  const enWithUnread = {
    ...en,
    components: {
      ...en.components,
      notifications: {
        ...en.components.notifications,
        unread: "Unread",
      },
    },
  };
  const { container } = render(
    <NextIntlClientProvider
      locale="en"
      messages={enWithUnread}
      timeZone="Asia/Shanghai"
    >
      <NotificationBell />
    </NextIntlClientProvider>,
  );

  // Unread items expose localized sr-only Unread text.
  expect(screen.getAllByText(/^Unread:/).length).toBe(2);

  // Clicking a focused linkless unread item projects it as read locally, blocks concurrent writes,
  // preserves the authoritative server unread count, and retains focus on the item container.
  const firstBtn = screen.getByText("Linkless unread").closest("button")!;
  firstBtn.focus();
  fireEvent.click(firstBtn);
  expect(mocks.mark).toHaveBeenCalledTimes(1);
  // Authoritative server count badge stays 2 (no QueryCache mutation).
  expect(container.querySelector(".bg-red-700")?.textContent).toBe("2");
  // Focused linkless item became a focusable read div and kept focus instead of falling to body.
  expect(document.activeElement?.tagName).toBe("DIV");
  expect(document.activeElement?.textContent).toContain("Linkless unread");
  // Synchronous admission guard blocks overlapping markAll / markOne while in flight.
  fireEvent.click(
    screen.getByRole("button", {
      name: en.components.notifications.markAllRead,
    }),
  );
  expect(mocks.all).not.toHaveBeenCalled();

  // Settling releases admission and rolls back local projection if server data did not update.
  act(() => {
    mocks.markSettled?.(undefined, new Error("Network"), {
      id: "unread-linkless",
    });
  });
  expect(screen.getByText("Linkless unread").closest("button")).toBeTruthy();

  // Focusing Mark All Read and clicking it moves focus to the scrollable notifications list when it unmounts.
  const markAllBtn = screen.getByRole("button", {
    name: en.components.notifications.markAllRead,
  });
  markAllBtn.focus();
  fireEvent.click(markAllBtn);
  expect(mocks.all).toHaveBeenCalledTimes(1);
  expect(
    screen.queryByRole("button", {
      name: en.components.notifications.markAllRead,
    }),
  ).toBeNull();
  expect(document.activeElement).toBe(
    screen.getByRole("list", { name: en.components.notifications.title }),
  );
});

it("coordinates a single role=alert when mutation and read failures overlap while preserving Retry", () => {
  const listRefetch = vi.fn().mockResolvedValue(undefined);
  mocks.list.mockReturnValue({
    data: [
      {
        id: "unread-1",
        event: null,
        context: null,
        title: "Cached notice",
        body: null,
        link: null,
        createdAt: new Date("2026-10-13T03:00:00Z"),
        readAt: null,
      },
    ],
    error: { message: "Read refresh failed" },
    refetch: listRefetch,
  });
  mocks.totalError = { message: "Count refresh failed" };
  mocks.markError = { message: "Mark one failed" };
  mocks.allError = { message: "Mark all failed" };

  render(
    <NextIntlClientProvider locale="en" messages={en} timeZone="Asia/Shanghai">
      <NotificationBell />
    </NextIntlClientProvider>,
  );

  const alerts = screen.getAllByRole("alert");
  expect(alerts).toHaveLength(1);
  expect(alerts[0]?.textContent).not.toContain(
    en.participantRecovery.refreshFailed,
  );
  expect(screen.getByText(en.participantRecovery.refreshFailed)).toBeTruthy();

  fireEvent.click(screen.getByRole("button", { name: en.uiPatterns.retry }));
  expect(listRefetch).toHaveBeenCalledOnce();
  expect(mocks.refetch).toHaveBeenCalledTimes(2);
});

it("blocks same-turn double-clicks on denied Retry and re-evicts notification caches on partial-failure Retry", async () => {
  mocks.realQueries = true;
  const queryClient = createQueryClient();
  activeQueryClient = queryClient;
  const defaults = queryClient.getDefaultOptions();
  queryClient.setDefaultOptions({
    ...defaults,
    queries: { ...defaults.queries, retry: false },
  });

  const { container } = render(
    <QueryClientProvider client={queryClient}>
      <NextIntlClientProvider
        locale="en"
        messages={en}
        timeZone="Asia/Shanghai"
      >
        <NotificationBell />
      </NextIntlClientProvider>
    </QueryClientProvider>,
  );

  openBell(container);
  await screen.findByText("Private notification heading");

  mocks.unreadError = { message: "Denied", data: { code: "FORBIDDEN" } };
  await act(async () => {
    await queryClient.refetchQueries({
      queryKey: [["notification", "unreadCount"]],
      exact: false,
    });
  });

  await screen.findByText(en.participantRecovery.accessDenied);

  // Partial failure: list succeeds (attempting to repopulate PII) while unread refetch rejects.
  // Same-turn double-click must dispatch strictly one retry batch and re-evict all notification caches.
  let resolveList!: (value: unknown) => void;
  mocks.holdListFetch = () =>
    new Promise((resolve) => {
      resolveList = resolve;
    });
  mocks.listError = null;
  mocks.totalError = null;
  mocks.rejectUnreadRefetchOnce = true;

  const listCallsBefore = mocks.listFetches.mock.calls.length;
  const retryBtn = screen.getByRole<HTMLButtonElement>("button", {
    name: en.uiPatterns.retry,
  });
  act(() => {
    retryBtn.click();
    retryBtn.click();
  });
  expect(mocks.listFetches).toHaveBeenCalledTimes(listCallsBefore + 1);
  expect(retryBtn.disabled).toBe(true);

  await act(async () => {
    resolveList([
      {
        id: "leaked-notice",
        event: null,
        context: null,
        title: "Partial retry PII",
        body: "Should be re-evicted",
        link: null,
        createdAt: new Date("2026-10-13T03:00:00Z"),
        readAt: null,
      },
    ]);
  });

  await waitFor(() => expect(retryBtn.disabled).toBe(false));
  for (const key of [
    [["notification", "list"]],
    [["notification", "unreadCount"]],
  ]) {
    expect(
      queryClient
        .getQueryCache()
        .findAll({ queryKey: key, exact: false })
        .filter((entry) => entry.state.data !== undefined),
    ).toHaveLength(0);
  }
});

it("emits zero heading elements (h1-h6) in loading, read-error, and access-denied states", () => {
  const wrap = () => (
    <NextIntlClientProvider locale="en" messages={en} timeZone="Asia/Shanghai">
      <NotificationBell />
    </NextIntlClientProvider>
  );

  // 1. Initial loading state (StatePanel via QueryFeedback) once opened.
  mocks.list.mockReturnValue({ data: undefined, error: null });
  const view = render(wrap());
  openBell(view.container);
  expect(screen.getByText(en.participantRecovery.loading).tagName).toBe("P");
  expect(
    view.container.querySelectorAll("h1, h2, h3, h4, h5, h6"),
  ).toHaveLength(0);
  expect(screen.queryAllByRole("heading")).toHaveLength(0);

  // 2. Initial read-error state (StatePanel via QueryFeedback).
  mocks.list.mockReturnValue({
    data: undefined,
    error: { message: "Offline" },
    refetch: mocks.refetch,
  });
  view.rerender(wrap());
  expect(screen.getByText(en.participantRecovery.loadFailed).tagName).toBe("P");
  expect(
    view.container.querySelectorAll("h1, h2, h3, h4, h5, h6"),
  ).toHaveLength(0);
  expect(screen.queryAllByRole("heading")).toHaveLength(0);

  // 3. Cached read-error state (InlineNotice via QueryFeedback).
  mocks.list.mockReturnValue({
    data: [],
    error: { message: "Offline" },
    refetch: mocks.refetch,
  });
  view.rerender(wrap());
  expect(screen.getByText(en.participantRecovery.refreshFailed).tagName).toBe(
    "P",
  );
  expect(
    view.container.querySelectorAll("h1, h2, h3, h4, h5, h6"),
  ).toHaveLength(0);
  expect(screen.queryAllByRole("heading")).toHaveLength(0);

  // 4. Access-denied state (StatePanel directly).
  openBell(view.container);
  mocks.list.mockReturnValue({
    data: undefined,
    error: { message: "Denied", data: { code: "FORBIDDEN" } },
    refetch: mocks.refetch,
  });
  view.rerender(wrap());
  expect(screen.getByText(en.participantRecovery.accessDenied).tagName).toBe(
    "P",
  );
  expect(
    view.container.querySelectorAll("h1, h2, h3, h4, h5, h6"),
  ).toHaveLength(0);
  expect(screen.queryAllByRole("heading")).toHaveLength(0);
});

it("disables Link prefetch on settings and notification items and defers list/totalUnread until opened", async () => {
  mocks.realQueries = true;
  const queryClient = createQueryClient();
  activeQueryClient = queryClient;
  const defaults = queryClient.getDefaultOptions();
  queryClient.setDefaultOptions({
    ...defaults,
    queries: { ...defaults.queries, retry: false },
  });

  const { container } = render(
    <QueryClientProvider client={queryClient}>
      <NextIntlClientProvider
        locale="en"
        messages={en}
        timeZone="Asia/Shanghai"
      >
        <NotificationBell />
      </NextIntlClientProvider>
    </QueryClientProvider>,
  );

  // While closed, only unreadCount() runs for badge freshness.
  await waitFor(() => expect(mocks.unreadFetches).toHaveBeenCalledTimes(1));
  expect(mocks.listFetches).not.toHaveBeenCalled();
  expect(mocks.totalUnreadFetches).not.toHaveBeenCalled();

  const settingsLink = screen.getByRole("link", {
    name: en.notificationPreferences.manage,
  });
  expect(settingsLink.getAttribute("data-prefetch")).toBe("false");

  // Opening triggers list and includeMuted totalUnread.
  openBell(container);
  await screen.findByText("Private notification heading");
  expect(mocks.listFetches).toHaveBeenCalledTimes(1);
  expect(mocks.totalUnreadFetches).toHaveBeenCalledTimes(1);

  // Closing re-gates list and totalUnread while unread stays enabled.
  closeBell(container);
  expect(mocks.listOptions).toHaveBeenLastCalledWith({ enabled: false });
  expect(mocks.totalUnreadOptions).toHaveBeenLastCalledWith({ enabled: false });
  expect(mocks.unreadOptions).toHaveBeenLastCalledWith({ enabled: true });
});

it("sets prefetch=false on linked notification items while preserving fragment nav and mark-read", () => {
  render(
    <NextIntlClientProvider locale="en" messages={en} timeZone="Asia/Shanghai">
      <NotificationBell />
    </NextIntlClientProvider>,
  );
  const settingsLink = screen.getByRole("link", {
    name: en.notificationPreferences.manage,
  });
  expect(settingsLink.getAttribute("data-prefetch")).toBe("false");
  const itemLink = screen
    .getByText("Fiona Example submitted a tutor application.")
    .closest("a")!;
  expect(itemLink.getAttribute("data-prefetch")).toBe("false");
});

it.each(["list", "totalUnread"] as const)(
  "keeps %s denial latched across close/reopen without auto-refetching and re-evicts on partial retry",
  async (deniedSource) => {
    mocks.realQueries = true;
    const queryClient = createQueryClient();
    activeQueryClient = queryClient;
    const defaults = queryClient.getDefaultOptions();
    queryClient.setDefaultOptions({
      ...defaults,
      queries: { ...defaults.queries, retry: false },
    });

    const { container } = render(
      <QueryClientProvider client={queryClient}>
        <NextIntlClientProvider
          locale="en"
          messages={en}
          timeZone="Asia/Shanghai"
        >
          <NotificationBell />
        </NextIntlClientProvider>
      </QueryClientProvider>,
    );

    openBell(container);
    await screen.findByText("Private notification heading");

    const denial = { message: "Denied", data: { code: "FORBIDDEN" } };
    if (deniedSource === "list") mocks.listError = denial;
    else mocks.totalError = denial;

    await act(async () => {
      await queryClient.refetchQueries({
        queryKey:
          deniedSource === "list"
            ? [["notification", "list"]]
            : [["notification", "unreadCount"]],
        exact: false,
      });
    });

    await screen.findByText(en.participantRecovery.accessDenied);
    const listCountAtDenial = mocks.listFetches.mock.calls.length;
    const totalCountAtDenial = mocks.totalUnreadFetches.mock.calls.length;

    // Close and reopen while denied: must NOT auto-refetch and must stay latched.
    mocks.listError = null;
    mocks.totalError = null;
    closeBell(container);
    openBell(container);
    await waitFor(() => expect(queryClient.isFetching()).toBe(0));
    expect(mocks.listFetches).toHaveBeenCalledTimes(listCountAtDenial);
    expect(mocks.totalUnreadFetches).toHaveBeenCalledTimes(totalCountAtDenial);
    expect(screen.getByText(en.participantRecovery.accessDenied)).toBeTruthy();

    // Partial retry after reopening: list succeeds while unread rejects -> caches re-evicted, denial stays latched.
    mocks.rejectUnreadRefetchOnce = true;
    fireEvent.click(screen.getByRole("button", { name: en.uiPatterns.retry }));
    await waitFor(() => expect(queryClient.isFetching()).toBe(0));
    expect(screen.getByText(en.participantRecovery.accessDenied)).toBeTruthy();
    expect(
      queryClient
        .getQueryCache()
        .findAll({ queryKey: [["notification", "list"]], exact: false })
        .filter((entry) => entry.state.data !== undefined),
    ).toHaveLength(0);
  },
);

it("keeps decorative 9+ unread badge outside <details> so it stays visible while closed and never triggers label-content-name-mismatch", () => {
  mocks.count = 12;
  mocks.totalCount = 12;
  const { container } = render(
    <NextIntlClientProvider locale="en" messages={en} timeZone="Asia/Shanghai">
      <NotificationBell />
    </NextIntlClientProvider>,
  );

  const details = container.querySelector("details")!;
  const summary = container.querySelector("summary")!;
  expect(summary.getAttribute("aria-label")).toBe("Notifications (12 unread)");
  expect(summary.textContent?.trim()).toBe("");
  const badge = container.querySelector(".bg-red-700")!;
  expect(badge.textContent).toBe("9+");
  expect(badge.getAttribute("aria-hidden")).toBe("true");
  expect(badge.className).toContain("pointer-events-none");
  expect(summary.contains(badge)).toBe(false);
  expect(details.contains(badge)).toBe(false);
});

it("does not mount an aria-busy loading status region while the dropdown is closed", () => {
  mocks.list.mockReturnValue({ data: undefined, error: null, isFetching: false });
  const { container } = render(
    <NextIntlClientProvider locale="en" messages={en} timeZone="Asia/Shanghai">
      <NotificationBell />
    </NextIntlClientProvider>,
  );
  expect(container.querySelector('[aria-busy="true"]')).toBeNull();
  openBell(container);
  expect(container.querySelector('[aria-busy="true"]')).toBeTruthy();
});

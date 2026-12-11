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
import { QueryClientProvider } from "@tanstack/react-query";
import { NextIntlClientProvider, type AbstractIntlMessages } from "next-intl";
import { createQueryClient } from "~/trpc/query-client";
import en from "../../../messages/en.json";
import zh from "../../../messages/zh.json";
import de from "../../../messages/de.json";
import el from "../../../messages/el.json";
import es from "../../../messages/es.json";
import fr from "../../../messages/fr.json";
import ja from "../../../messages/ja.json";
import ko from "../../../messages/ko.json";
import { PolicyConsent } from "./policy-consent";

const mocks = vi.hoisted(() => ({
  fallbackClient: null as null | { clear: () => void },
  realQueries: false,
  policy: vi.fn<(...args: unknown[]) => unknown>(),
  policyOptions: vi.fn(),
  policyFetches: vi.fn(),
  policyError: null as null | { message: string; data?: { code?: string } },
  policyData: null as null | {
    accepted: boolean;
    revision: string;
    documents: Array<{
      locale: string;
      title: string;
      body: string;
      version: string;
    }>;
  },
  deferredPolicy: null as null | {
    resolve: (data: unknown) => void;
    reject: (err: Error) => void;
  },
  refetch: vi.fn(),
  accept: vi.fn(),
  acceptAsync: vi.fn(),
  acceptReset: vi.fn(),
  acceptPending: false,
  acceptDeniedCode: undefined as undefined | "FORBIDDEN" | "UNAUTHORIZED",
  acceptError: null as { message: string; data?: { code?: string } } | null,
  acceptOnSuccess: undefined as
    | ((result: unknown, variables: { revision: string }) => Promise<void> | void)
    | undefined,
  prepare: vi.fn(),
  cancelTicket: vi.fn(),
}));
vi.mock("~/trpc/react", async () => {
  const { useContext } = await import("react");
  const { QueryClientContext, useMutation, useQuery } =
    await import("@tanstack/react-query");
  const { createTestQueryClient: makeClient } = await import("~/test/query-client");
  const fallbackClient = makeClient();
  mocks.fallbackClient = fallbackClient;
  return {
    api: {
      student: {
        policy: {
          useQuery: (
            input: { slug: string },
            options?: { enabled?: boolean },
          ) => {
            mocks.policyOptions(options);
            const client = useContext(QueryClientContext) ?? fallbackClient;
            const live = useQuery(
              {
                queryKey: [
                  ["student", "policy"],
                  { input, type: "query" },
                ],
                queryFn: async () => {
                  mocks.policyFetches();
                  if (mocks.deferredPolicy) {
                    return new Promise((resolve, reject) => {
                      mocks.deferredPolicy = { resolve, reject };
                    });
                  }
                  if (mocks.policyError) {
                    throw Object.assign(
                      new Error(mocks.policyError.message),
                      mocks.policyError,
                    );
                  }
                  return mocks.policyData;
                },
                enabled: mocks.realQueries && options?.enabled !== false,
                retry: false,
              },
              client,
            );
            if (mocks.realQueries) return live;
            return mocks.policy(input, options);
          },
        },
        acceptPolicy: {
          useMutation: (options?: {
            onSuccess?: (
              result: unknown,
              variables: { revision: string },
            ) => Promise<void> | void;
            onError?: () => void;
            onSettled?: () => void;
          }) => {
            mocks.acceptOnSuccess = options?.onSuccess;
            const client = useContext(QueryClientContext) ?? fallbackClient;
            const live = useMutation(
              {
                mutationFn: async (input: { revision: string }) => {
                  mocks.acceptAsync(input);
                  if (mocks.acceptDeniedCode) {
                    throw Object.assign(new Error(mocks.acceptDeniedCode), {
                      data: { code: mocks.acceptDeniedCode },
                    });
                  }
                  return { ok: true };
                },
                onSuccess: options?.onSuccess,
                onError: options?.onError,
                onSettled: options?.onSettled,
              },
              client,
            );
            if (mocks.realQueries) return live;
            return {
              mutate: mocks.accept,
              mutateAsync: mocks.acceptAsync,
              reset: mocks.acceptReset,
              isPending: mocks.acceptPending,
              error: mocks.acceptError,
            };
          },
        },
      },
      studentWorkflow: {
        prepareAction: {
          useMutation: () => ({
            mutateAsync: mocks.prepare,
            reset: vi.fn(),
          }),
        },
        cancelAction: {
          useMutation: () => ({ mutate: mocks.cancelTicket }),
        },
      },
    },
  };
});

let queryClient: ReturnType<typeof createQueryClient>;

const documents = [
  {
    locale: "en",
    title: "Tutor policy",
    body: "## Published rules\nEnglish policy.",
    version: "v2",
  },
  {
    locale: "zh",
    title: "导师政策",
    body: "## 已发布的规则\n中文政策。",
    version: "v2",
  },
];
let query: {
  data: { accepted: boolean; revision: string; documents: typeof documents };
  isFetching: boolean;
  error: Error | null;
  refetch: typeof mocks.refetch;
};
function subject(
  locale = "en",
  // Locales can omit keys served by the application's English fallback.
  messages: AbstractIntlMessages = en,
  slug: "tutor-policy" | "tutee-policy" = "tutor-policy",
) {
  return (
    <NextIntlClientProvider locale={locale} messages={messages}>
      <PolicyConsent slug={slug} />
    </NextIntlClientProvider>
  );
}
function open(name = "current policy") {
  const trigger = screen.getByRole("button", { name });
  trigger.focus();
  fireEvent.click(trigger);
  return trigger;
}
beforeEach(() => {
  vi.clearAllMocks();
  queryClient = createQueryClient();
  const defaults = queryClient.getDefaultOptions();
  queryClient.setDefaultOptions({
    ...defaults,
    queries: { ...defaults.queries, retry: false },
    mutations: { retry: false },
  });
  mocks.realQueries = false;
  mocks.policyError = null;
  mocks.policyData = { accepted: false, revision: "v2", documents };
  mocks.deferredPolicy = null;
  mocks.acceptPending = false;
  mocks.acceptDeniedCode = undefined;
  mocks.acceptError = null;
  query = {
    data: { accepted: true, revision: "v2", documents },
    isFetching: false,
    error: null,
    refetch: mocks.refetch,
  };
  mocks.policy.mockImplementation(() => query);
  Object.defineProperties(HTMLDialogElement.prototype, {
    showModal: {
      configurable: true,
      value: function (this: HTMLDialogElement) {
        this.setAttribute("open", "");
      },
    },
    close: {
      configurable: true,
      value: function (this: HTMLDialogElement) {
        this.removeAttribute("open");
      },
    },
  });
});
afterEach(() => {
  cleanup();
  queryClient.clear();
  mocks.fallbackClient?.clear();
  vi.resetAllMocks();
});

it("keeps the link when a deployment overrides the legacy plain-text message", () => {
  render(
    subject("en", {
      ...en,
      workflows: { ...en.workflows, accepted: "Custom acceptance message." },
    }),
  );
  open();
  expect(screen.getByRole("dialog", { name: "Tutor policy" })).toBeTruthy();
});

it.each(Object.entries({ en, zh, de, el, es, fr, ja, ko }))(
  "opens localized published text with English fallback in %s",
  (locale, messages) => {
    render(subject(locale, messages));
    expect(screen.queryByRole("dialog")).toBeNull();
    const linkLabel = /<policy>([^<]+)<\/policy>/.exec(
      messages.workflows.acceptedWithPolicy,
    )?.[1];
    expect(linkLabel).toBeTruthy();
    open(linkLabel);
    const dialog = screen.getByRole("dialog", {
      name: locale === "zh" ? "导师政策" : "Tutor policy",
    });
    expect(
      within(dialog).getByText(
        locale === "zh" ? "中文政策。" : "English policy.",
      ),
    ).toBeTruthy();
    expect(within(dialog).getByText("v2")).toBeTruthy();
    expect(mocks.refetch).toHaveBeenCalledOnce();
    expect(mocks.accept).not.toHaveBeenCalled();
    expect(screen.queryByRole("textbox")).toBeNull();
  },
);

it.each(["button", "escape", "backdrop"])(
  "dismisses by %s and restores focus",
  (method) => {
    render(subject());
    const trigger = open();
    const dialog = screen.getByRole("dialog");
    // Content clicks must not dismiss the reader.
    fireEvent.click(screen.getByText("English policy."));
    expect(screen.getByRole("dialog")).toBeTruthy();
    if (method === "button")
      fireEvent.click(within(dialog).getByRole("button", { name: "Close" }));
    else if (method === "escape")
      fireEvent(
        dialog,
        new Event("cancel", { bubbles: false, cancelable: true }),
      );
    else fireEvent.click(dialog);
    expect(screen.queryByRole("dialog")).toBeNull();
    expect(document.activeElement).toBe(trigger);
    open();
    expect(mocks.refetch).toHaveBeenCalledTimes(2);
  },
);

it("hides stale text while refreshing and keeps a newer unaccepted publication readable", () => {
  const view = render(subject());
  open();
  query = { ...query, isFetching: true };
  view.rerender(subject());
  expect(screen.getByRole("status")).toBeTruthy();
  expect(screen.queryByText("English policy.")).toBeNull();
  query = {
    ...query,
    isFetching: false,
    data: {
      accepted: false,
      revision: "v3",
      documents: [
        {
          locale: "en",
          title: "New policy",
          body: "Latest rules.",
          version: "v3",
        },
      ],
    },
  };
  view.rerender(subject());
  expect(screen.getByRole("dialog", { name: "New policy" })).toBeTruthy();
  expect(screen.getByText("Latest rules.")).toBeTruthy();
  expect(mocks.accept).not.toHaveBeenCalled();
  fireEvent.click(screen.getByRole("button", { name: "Close" }));
  expect(
    screen.getByRole("textbox", { name: en.workflows.signature }),
  ).toBeTruthy();
});

it("shows refresh failures without stale content and retries in the same popup", () => {
  const view = render(subject());
  open();
  query = { ...query, error: new Error("Network failed") };
  view.rerender(subject());
  expect(screen.getByRole("alert").textContent).toBe(
    en.workflow.policyLoadError,
  );
  expect(screen.queryByText("English policy.")).toBeNull();
  fireEvent.click(
    screen.getByRole("button", { name: en.workflow.policyRefresh }),
  );
  expect(mocks.refetch).toHaveBeenCalledTimes(2);
  query = { ...query, error: null };
  view.rerender(subject());
  expect(screen.getByText("English policy.")).toBeTruthy();
});

it("falls back to English for a blank translation and handles missing publications", () => {
  query.data.documents = [{ ...documents[1]!, body: " " }, documents[0]!];
  const view = render(subject("zh", zh));
  open("当前政策");
  expect(screen.getByText("English policy.")).toBeTruthy();
  query = { ...query, data: { ...query.data, documents: [] } };
  view.rerender(subject("zh", zh));
  expect(screen.getByRole("alert")).toBeTruthy();
});

it("requests the relevant tutee policy when used without gated children", () => {
  render(subject("en", en, "tutee-policy"));
  open();
  expect(mocks.policy).toHaveBeenCalledWith(
    { slug: "tutee-policy" },
    { enabled: true },
  );
});

it("skips whitespace-only locale documents in the consent form and falls back to English or load error", () => {
  query = {
    ...query,
    data: {
      accepted: false,
      revision: "v2",
      documents: [{ ...documents[1]!, body: "   \n " }, documents[0]!],
    },
  };
  const view = render(subject("zh", zh));
  expect(screen.getByText("English policy.")).toBeTruthy();

  query = {
    ...query,
    data: {
      accepted: false,
      revision: "v2",
      documents: [
        { ...documents[1]!, body: "   " },
        { ...documents[0]!, body: "  " },
      ],
    },
  };
  view.rerender(subject("zh", zh));
  expect(screen.getByText(zh.workflow.policyLoadError)).toBeTruthy();
  expect(screen.queryByRole("textbox")).toBeNull();
});

it("exposes a keyboard-scrollable named policy region and submits tutor-policy directly", async () => {
  query = {
    ...query,
    data: { accepted: false, revision: "v2", documents },
  };
  render(subject("en", en, "tutor-policy"));

  const heading = screen.getByRole("heading", { level: 2, name: en.workflows.policy });
  const region = screen.getByRole("region", { name: en.workflows.policy });
  expect(heading.id).toBeTruthy();
  expect(region.getAttribute("aria-labelledby")).toBe(heading.id);
  expect(region.tabIndex).toBe(0);
  expect(region.className).toContain("focus-visible:ring-inset");
  expect(region.className).toContain("forced-colors:focus-visible:-outline-offset-2");

  fireEvent.change(screen.getByRole("textbox", { name: en.workflows.signature }), {
    target: { value: "  Alex Chen  " },
  });
  fireEvent.click(screen.getByRole("button", { name: en.workflows.accept }));

  expect(mocks.accept).toHaveBeenCalledExactlyOnceWith({
    slug: "tutor-policy",
    revision: "v2",
    signature: "Alex Chen",
  });
});

it("confirms tutee-policy via TimedActionDialog and retries failed post-save refresh without re-submitting", async () => {
  vi.useFakeTimers();
  try {
    vi.setSystemTime(new Date("2030-01-01T00:00:00Z"));
    mocks.prepare.mockResolvedValue({
      id: "ticket-policy-1",
      serverNow: new Date("2030-01-01T00:00:00Z"),
      readyAt: new Date("2030-01-01T00:00:02Z"),
      expiresAt: new Date("2030-01-01T00:30:00Z"),
    });
    mocks.acceptAsync.mockImplementation(async (variables: { revision: string }) => {
      await mocks.acceptOnSuccess?.(undefined, variables);
    });
    mocks.refetch
      .mockResolvedValueOnce({ data: { accepted: false, revision: "v2", documents }, error: null })
      .mockResolvedValueOnce({ data: { accepted: true, revision: "v2", documents }, error: null });

    query = {
      ...query,
      data: { accepted: false, revision: "v2", documents },
    };
    const view = render(subject("en", en, "tutee-policy"));

    fireEvent.change(screen.getByRole("textbox", { name: en.workflows.signature }), {
      target: { value: "Jordan Lin" },
    });
    fireEvent.click(screen.getByRole("button", { name: en.workflows.accept }));

    expect(screen.getByRole("dialog")).toBeTruthy();
    await act(async () => {
      await Promise.resolve();
    });
    await act(async () => {
      vi.advanceTimersByTime(2_000);
    });
    await act(async () => {
      fireEvent.click(screen.getByRole("button", { name: en.workflow.confirm }));
      await Promise.resolve();
    });

    expect(mocks.acceptAsync).toHaveBeenCalledExactlyOnceWith({
      slug: "tutee-policy",
      revision: "v2",
      signature: "Jordan Lin",
      ticket: "ticket-policy-1",
    });

    // Post-save refresh did not observe accepted=true yet; show retry banner without re-mutating.
    expect(screen.getByRole("alert").textContent).toContain(
      en.sessionPlanning.savedRefreshFailed,
    );
    const retryBtn = screen.getByRole("button", { name: en.workflow.retryRefresh });
    await act(async () => {
      fireEvent.click(retryBtn);
      await Promise.resolve();
    });
    expect(mocks.refetch).toHaveBeenCalledTimes(2);
    expect(mocks.acceptAsync).toHaveBeenCalledTimes(1);

    query = {
      ...query,
      data: { accepted: true, revision: "v2", documents },
    };
    view.rerender(subject("en", en, "tutee-policy"));
    expect(screen.queryByRole("alert")).toBeNull();
  } finally {
    vi.useRealTimers();
  }
});

it.each([
  {
    uiLocale: "zh",
    uiMessages: zh,
    docLocale: "en",
    expectedDir: "ltr",
    body: "Fallback English policy body.",
  },
  {
    uiLocale: "en",
    uiMessages: en,
    docLocale: "ar",
    expectedDir: "rtl",
    body: "نص السياسة باللغة العربية.",
  },
])(
  "propagates document lang=$docLocale and dir=$expectedDir to the policy region and confirmation dialog",
  async ({ uiLocale, uiMessages, docLocale, expectedDir, body }) => {
    mocks.prepare.mockResolvedValue({
      id: "ticket-lang-1",
      serverNow: new Date("2030-01-01T00:00:00Z"),
      readyAt: new Date("2030-01-01T00:00:02Z"),
      expiresAt: new Date("2030-01-01T00:30:00Z"),
    });
    query = {
      ...query,
      data: {
        accepted: false,
        revision: "v2",
        documents: [{ locale: docLocale, title: "Policy", body, version: "v2" }],
      },
    };
    render(subject(uiLocale, uiMessages, "tutee-policy"));

    const region = screen.getByRole("region", { name: uiMessages.workflows.policy });
    expect(region.getAttribute("lang")).toBe(docLocale);
    expect(region.getAttribute("dir")).toBe(expectedDir);

    fireEvent.change(
      screen.getByRole("textbox", { name: uiMessages.workflows.signature }),
      { target: { value: "Jordan Lin" } },
    );
    await act(async () => {
      fireEvent.click(
        screen.getByRole("button", { name: uiMessages.workflows.accept }),
      );
      await Promise.resolve();
    });

    const dialog = screen.getByRole("dialog");
    const bodyText = within(dialog).getByText(body);
    const bodyWrapper = bodyText.closest("[lang]");
    expect(bodyWrapper?.getAttribute("lang")).toBe(docLocale);
    expect(bodyWrapper?.getAttribute("dir")).toBe(expectedDir);
  },
);

it.each([
  {
    locale: "zh",
    messages: zh,
    queryMessage: "Viewer cannot acquire participant membership.",
    expectedQuery: "观察员账号无法获得参与者身份。",
    saveMessage: "Policy changed. Read the latest version.",
    expectedSave: "协议已变更，请阅读最新版本。",
  },
  {
    locale: "es",
    messages: es,
    queryMessage: "This account cannot accept that policy.",
    expectedQuery: "Esta cuenta no puede aceptar esa política.",
    saveMessage: "Policy changed. Read the latest version.",
    expectedSave: "La política ha cambiado. Lee la última versión.",
  },
])(
  "localizes policy load and accept errors in $locale",
  ({ locale, messages, queryMessage, expectedQuery, saveMessage, expectedSave }) => {
    query = {
      ...query,
      error: new Error(queryMessage),
    };
    const view = render(subject(locale, messages, "tutor-policy"));
    expect(screen.getByText(expectedQuery)).toBeTruthy();
    expect(screen.queryByText(queryMessage)).toBeNull();

    query = {
      ...query,
      error: null,
      data: { accepted: false, revision: "v2", documents },
    };
    mocks.acceptError = { message: saveMessage };
    view.rerender(subject(locale, messages, "tutor-policy"));
    expect(screen.getByRole("alert").textContent).toBe(expectedSave);
    expect(screen.queryByText(saveMessage)).toBeNull();
  },
);

it("keeps latched denied StatePanel body localized in zh and never leaks Offline or unmapped English", () => {
  query = {
    ...query,
    error: Object.assign(new Error("FORBIDDEN"), {
      data: { code: "FORBIDDEN" },
    }),
  };
  const view = render(subject("zh", zh, "tutor-policy"));
  expect(screen.getByRole("status").textContent).toContain(
    zh.participantRecovery.accessDenied,
  );
  expect(screen.getByRole("status").textContent).toContain(
    "你没有权限执行此操作。",
  );

  // Follow-up transient transport error ("Offline") while denial is latched must never leak.
  query = {
    ...query,
    error: Object.assign(new Error("Offline"), {
      data: { code: "INTERNAL_SERVER_ERROR" },
    }),
  };
  view.rerender(subject("zh", zh, "tutor-policy"));
  expect(screen.getByRole("status").textContent).toContain(
    zh.participantRecovery.accessDenied,
  );
  expect(screen.getByRole("status").textContent).not.toContain("Offline");

  // Unmapped English denial message while latched must also never leak into zh.
  query = {
    ...query,
    error: Object.assign(new Error("Custom English denial"), {
      data: { code: "FORBIDDEN" },
    }),
  };
  view.rerender(subject("zh", zh, "tutor-policy"));
  expect(screen.getByRole("status").textContent).toContain(
    zh.participantRecovery.accessDenied,
  );
  expect(screen.getByRole("status").textContent).not.toContain(
    "Custom English denial",
  );
});

it("wires signature aria-invalid and aria-describedby to save.error and resets on edit", () => {
  query = {
    ...query,
    data: { accepted: false, revision: "v2", documents },
  };
  const view = render(subject("en", en, "tutor-policy"));
  const input = screen.getByRole<HTMLInputElement>("textbox", {
    name: en.workflows.signature,
  });
  expect(input.getAttribute("aria-invalid")).toBeNull();
  expect(input.getAttribute("aria-describedby")).toBeNull();

  mocks.acceptError = { message: "Policy changed. Read the latest version." };
  view.rerender(subject("en", en, "tutor-policy"));

  const alert = screen.getByRole("alert");
  expect(alert.id).toBeTruthy();
  expect(input.getAttribute("aria-invalid")).toBe("true");
  expect(input.getAttribute("aria-describedby")).toBe(alert.id);
  expect(document.getElementById(input.getAttribute("aria-describedby")!)).toBe(
    alert,
  );

  fireEvent.change(input, { target: { value: "Alex Chen" } });
  expect(mocks.acceptReset).toHaveBeenCalledOnce();
});

it("falls back to localized copy instead of leaking unmapped Offline save errors in zh", async () => {
  mocks.prepare.mockResolvedValue({
    id: "ticket-zh-1",
    serverNow: new Date("2030-01-01T00:00:00Z"),
    readyAt: new Date("2030-01-01T00:00:02Z"),
    expiresAt: new Date("2030-01-01T00:30:00Z"),
  });
  query = {
    ...query,
    data: { accepted: false, revision: "v2", documents },
  };
  mocks.acceptError = { message: "Offline" };
  const view = render(subject("zh", zh, "tutor-policy"));

  expect(screen.getByRole("alert").textContent).toBe(zh.workflow.actionFailed);
  expect(screen.getByRole("alert").textContent).not.toContain("Offline");

  // Confirming dialog for tutee-policy also localizes unmapped Offline errors in zh.
  view.rerender(subject("zh", zh, "tutee-policy"));
  fireEvent.change(
    screen.getByRole("textbox", { name: zh.workflows.signature }),
    { target: { value: "陈小明" } },
  );
  await act(async () => {
    fireEvent.click(screen.getByRole("button", { name: zh.workflows.accept }));
    await Promise.resolve();
  });
  const dialog = screen.getByRole("dialog");
  expect(within(dialog).getByRole("alert").textContent).toBe(
    zh.workflow.actionFailed,
  );
  expect(within(dialog).getByRole("alert").textContent).not.toContain(
    "Offline",
  );
});

it("deduplicates same-turn double-clicks on retrySavedRefresh and releases the guard after settlement", async () => {
  let resolveRetry!: (value: unknown) => void;
  mocks.refetch
    .mockResolvedValueOnce({
      data: { accepted: false, revision: "v2", documents },
      error: null,
    })
    .mockImplementationOnce(
      () =>
        new Promise((resolve) => {
          resolveRetry = resolve;
        }),
    )
    .mockResolvedValueOnce({
      data: { accepted: true, revision: "v2", documents },
      error: null,
    });

  query = {
    ...query,
    data: { accepted: false, revision: "v2", documents },
  };
  render(subject("en", en, "tutor-policy"));

  await act(async () => {
    await mocks.acceptOnSuccess?.(undefined, { revision: "v2" });
  });
  expect(mocks.refetch).toHaveBeenCalledTimes(1);

  const retryBtn = screen.getByRole<HTMLButtonElement>("button", {
    name: en.workflow.retryRefresh,
  });
  act(() => {
    retryBtn.click();
    expect(retryBtn.disabled).toBe(false);
    retryBtn.click();
  });
  expect(mocks.refetch).toHaveBeenCalledTimes(2);
  expect(retryBtn.disabled).toBe(true);

  await act(async () => {
    resolveRetry({
      data: { accepted: false, revision: "v2", documents },
      error: null,
    });
  });
  expect(retryBtn.disabled).toBe(false);

  await act(async () => {
    fireEvent.click(retryBtn);
    await Promise.resolve();
  });
  expect(mocks.refetch).toHaveBeenCalledTimes(3);
  expect(screen.queryByRole("alert")).toBeNull();
});

it.each(["FORBIDDEN", "UNAUTHORIZED"] as const)(
  "latches denial when acceptPolicy returns %s, closes TimedActionDialog, evicts policy cache, and recovers on Retry",
  async (code) => {
    vi.useFakeTimers({ shouldAdvanceTime: true });
    try {
      vi.setSystemTime(new Date("2030-01-01T00:00:00Z"));
      mocks.realQueries = true;
      mocks.policyData = { accepted: false, revision: "v2", documents };
      mocks.acceptDeniedCode = code;
      mocks.prepare.mockResolvedValue({
        id: "ticket-denied-1",
        serverNow: new Date("2030-01-01T00:00:00Z"),
        readyAt: new Date("2030-01-01T00:00:02Z"),
        expiresAt: new Date("2030-01-01T00:30:00Z"),
      });

      render(
        <QueryClientProvider client={queryClient}>
          {subject("en", en, "tutee-policy")}
        </QueryClientProvider>,
      );

      await screen.findByText("English policy.");
      expect(mocks.policyFetches).toHaveBeenCalledTimes(1);

      fireEvent.change(
        screen.getByRole("textbox", { name: en.workflows.signature }),
        { target: { value: "Jordan Lin" } },
      );
      fireEvent.click(screen.getByRole("button", { name: en.workflows.accept }));
      expect(screen.getByRole("dialog")).toBeTruthy();

      await act(async () => {
        await Promise.resolve();
      });
      await act(async () => {
        vi.advanceTimersByTime(2_000);
      });
      await act(async () => {
        fireEvent.click(
          screen.getByRole("button", { name: en.workflow.confirm }),
        );
        await Promise.resolve();
      });

      await waitFor(() =>
        expect(
          screen.getByText(en.participantRecovery.accessDenied),
        ).toBeTruthy(),
      );
      expect(screen.queryByRole("dialog")).toBeNull();
      expect(screen.queryByText("English policy.")).toBeNull();
      expect(mocks.policyOptions).toHaveBeenLastCalledWith({ enabled: false });
      expect(
        queryClient
          .getQueryCache()
          .findAll({ queryKey: [["student", "policy"]], exact: false })
          .filter((entry) => entry.state.data !== undefined),
      ).toHaveLength(0);
      expect(mocks.policyFetches).toHaveBeenCalledTimes(1);
      expect(mocks.acceptAsync).toHaveBeenCalledTimes(1);

      // Failed denied Retry keeps denial latched and re-evicts policy cache without replaying acceptPolicy.
      mocks.policyError = {
        message: "Offline",
        data: { code: "INTERNAL_SERVER_ERROR" },
      };
      fireEvent.click(
        screen.getByRole("button", { name: en.workflow.policyRefresh }),
      );
      await waitFor(() => expect(queryClient.isFetching()).toBe(0));
      expect(
        screen.getByText(en.participantRecovery.accessDenied),
      ).toBeTruthy();
      expect(screen.queryByText("English policy.")).toBeNull();
      expect(
        queryClient
          .getQueryCache()
          .findAll({ queryKey: [["student", "policy"]], exact: false })
          .filter((entry) => entry.state.data !== undefined),
      ).toHaveLength(0);
      expect(mocks.acceptAsync).toHaveBeenCalledTimes(1);

      // Successful denied Retry restores access and resets save.error without replaying acceptPolicy.
      mocks.policyError = null;
      mocks.acceptPending = false;
  mocks.acceptDeniedCode = undefined;
      fireEvent.click(
        screen.getByRole("button", { name: en.workflow.policyRefresh }),
      );
      await screen.findByText("English policy.");
      const signatureInput = screen.getByRole<HTMLInputElement>("textbox", {
        name: en.workflows.signature,
      });
      expect(signatureInput.value).toBe("");
      expect(mocks.policyOptions).toHaveBeenLastCalledWith({ enabled: true });
      expect(screen.queryByRole("alert")).toBeNull();
      expect(mocks.acceptAsync).toHaveBeenCalledTimes(1);
    } finally {
      vi.useRealTimers();
    }
  },
);

it("deduplicates same-turn double-clicks on non-denied policy retry buttons and releases after settlement", async () => {
  // 1. CurrentPolicyDialog retry button (line 118).
  let rejectDialogRetry!: (err: Error) => void;
  mocks.refetch
    .mockResolvedValueOnce(undefined)
    .mockImplementationOnce(
      () =>
        new Promise((_resolve, reject) => {
          rejectDialogRetry = reject;
        }),
    )
    .mockResolvedValueOnce(undefined);

  const view = render(subject());
  await act(async () => {
    open();
  });
  query = { ...query, error: new Error("Network failed") };
  view.rerender(subject());
  const dialogRetry = screen.getByRole<HTMLButtonElement>("button", {
    name: en.workflow.policyRefresh,
  });

  act(() => {
    dialogRetry.click();
    dialogRetry.click();
  });
  expect(mocks.refetch).toHaveBeenCalledTimes(2);

  await act(async () => {
    rejectDialogRetry(new Error("Still offline"));
  });

  act(() => {
    dialogRetry.click();
  });
  expect(mocks.refetch).toHaveBeenCalledTimes(3);

  // 2. Missing-document StatePanel retry button (line 187).
  cleanup();
  mocks.refetch.mockReset();
  let rejectMissingRetry!: (err: Error) => void;
  mocks.refetch
    .mockImplementationOnce(
      () =>
        new Promise((_resolve, reject) => {
          rejectMissingRetry = reject;
        }),
    )
    .mockResolvedValueOnce(undefined);
  query = {
    ...query,
    error: null,
    data: { accepted: false, revision: "v2", documents: [] },
  };
  render(subject());
  const missingRetry = screen.getByRole<HTMLButtonElement>("button", {
    name: en.workflow.policyRefresh,
  });

  act(() => {
    missingRetry.click();
    missingRetry.click();
  });
  expect(mocks.refetch).toHaveBeenCalledTimes(1);

  await act(async () => {
    rejectMissingRetry(new Error("Still offline"));
  });

  act(() => {
    missingRetry.click();
  });
  expect(mocks.refetch).toHaveBeenCalledTimes(2);
});

it("deduplicates same-turn double-clicks on the accepted-state current policy button and releases the lock after settlement", async () => {
  let rejectPolicyRead!: (err: Error) => void;
  mocks.refetch
    .mockImplementationOnce(
      () =>
        new Promise((_resolve, reject) => {
          rejectPolicyRead = reject;
        }),
    )
    .mockResolvedValueOnce(undefined);

  render(subject());
  const trigger = screen.getByRole<HTMLButtonElement>("button", {
    name: "current policy",
  });

  act(() => {
    trigger.click();
    trigger.click();
  });
  expect(screen.getByRole("dialog", { name: "Tutor policy" })).toBeTruthy();
  expect(mocks.refetch).toHaveBeenCalledTimes(1);

  await act(async () => {
    rejectPolicyRead(new Error("Offline"));
  });

  fireEvent.click(
    within(screen.getByRole("dialog")).getByRole("button", { name: "Close" }),
  );
  await act(async () => {
    fireEvent.click(trigger);
  });
  expect(mocks.refetch).toHaveBeenCalledTimes(2);
});

it("preserves the typed signature across non-denied transient policy read errors", () => {
  query = {
    ...query,
    data: { accepted: false, revision: "v2", documents },
  };
  const view = render(subject("en", en, "tutor-policy"));
  fireEvent.change(
    screen.getByRole("textbox", { name: en.workflows.signature }),
    { target: { value: "Jordan Lin" } },
  );

  query = { ...query, error: new Error("Temporary network error") };
  view.rerender(subject("en", en, "tutor-policy"));
  expect(screen.getByRole("alert").textContent).toContain(
    en.workflow.policyLoadError,
  );

  query = { ...query, error: null };
  view.rerender(subject("en", en, "tutor-policy"));
  const signatureInput = screen.getByRole<HTMLInputElement>("textbox", {
    name: en.workflows.signature,
  });
  expect(signatureInput.value).toBe("Jordan Lin");
});

it("clears acceptedRevision after confirmed acceptance so a later transient read error shows normal read copy instead of savedRefreshFailed", async () => {
  mocks.refetch.mockResolvedValueOnce({
    data: { accepted: true, revision: "v2", documents },
    error: null,
  });
  query = {
    ...query,
    data: { accepted: false, revision: "v2", documents },
  };
  const view = render(subject("en", en, "tutor-policy"));

  await act(async () => {
    await mocks.acceptOnSuccess?.(undefined, { revision: "v2" });
  });

  // Transition to accepted=true, then hit a subsequent transient read error.
  query = {
    ...query,
    data: { accepted: true, revision: "v2", documents },
  };
  view.rerender(subject("en", en, "tutor-policy"));

  query = {
    ...query,
    error: new Error("Temporary network error"),
  };
  view.rerender(subject("en", en, "tutor-policy"));

  expect(screen.getByRole("alert").textContent).toContain(
    en.workflow.policyLoadError,
  );
  expect(screen.queryByText(en.sessionPlanning.savedRefreshFailed)).toBeNull();
});

it("clears acceptedRevision on denial after an acceptance attempt so signature input and Accept button remain enabled upon recovery", async () => {
  mocks.realQueries = true;
  mocks.policyData = { accepted: false, revision: "v2", documents };
  render(
    <QueryClientProvider client={queryClient}>
      {subject("en", en, "tutor-policy")}
    </QueryClientProvider>,
  );

  await screen.findByText("English policy.");

  // Simulate post-acceptance refresh failing with FORBIDDEN (e.g. session revoked mid-save).
  mocks.policyError = {
    message: "Forbidden",
    data: { code: "FORBIDDEN" },
  };
  await act(async () => {
    await mocks.acceptOnSuccess?.(undefined, { revision: "v2" });
  });
  await waitFor(() =>
    expect(screen.getByText(en.participantRecovery.accessDenied)).toBeTruthy(),
  );

  // Recover to unaccepted revision v2 -> signature input and Accept button must NOT stay locked.
  mocks.policyError = null;
  mocks.policyData = { accepted: false, revision: "v2", documents };
  fireEvent.click(
    screen.getByRole("button", { name: en.workflow.policyRefresh }),
  );
  await screen.findByText("English policy.");

  const signatureInput = screen.getByRole<HTMLInputElement>("textbox", {
    name: en.workflows.signature,
  });
  expect(signatureInput.disabled).toBe(false);
  fireEvent.change(signatureInput, { target: { value: "Jordan Lin" } });
  const acceptBtn = screen.getByRole<HTMLButtonElement>("button", {
    name: en.workflows.accept,
  });
  expect(acceptBtn.disabled).toBe(false);
  expect(screen.queryByText(en.sessionPlanning.savedRefreshFailed)).toBeNull();
});

it("wires aria-busy on the consent form while saving or retrying post-save refresh", async () => {
  let resolveRetry!: (value: unknown) => void;
  mocks.refetch
    .mockResolvedValueOnce({
      data: { accepted: false, revision: "v2", documents },
      error: null,
    })
    .mockImplementationOnce(
      () =>
        new Promise((resolve) => {
          resolveRetry = resolve;
        }),
    );

  query = {
    ...query,
    data: { accepted: false, revision: "v2", documents },
  };
  const view = render(subject("en", en, "tutor-policy"));
  const form = view.container.querySelector("form")!;
  expect(form.getAttribute("aria-busy")).toBe("false");

  mocks.acceptPending = true;
  view.rerender(subject("en", en, "tutor-policy"));
  expect(form.getAttribute("aria-busy")).toBe("true");

  mocks.acceptPending = false;
  view.rerender(subject("en", en, "tutor-policy"));
  expect(form.getAttribute("aria-busy")).toBe("false");

  await act(async () => {
    await mocks.acceptOnSuccess?.(undefined, { revision: "v2" });
  });
  const retryBtn = screen.getByRole("button", {
    name: en.workflow.retryRefresh,
  });
  act(() => {
    fireEvent.click(retryBtn);
  });
  expect(form.getAttribute("aria-busy")).toBe("true");

  await act(async () => {
    resolveRetry({
      data: { accepted: false, revision: "v2", documents },
      error: null,
    });
  });
  expect(form.getAttribute("aria-busy")).toBe("false");
});

it("clears acceptedRevision and refreshFailed when a background refetch confirms acceptance so a later transient read error does not show savedRefreshFailed", async () => {
  mocks.realQueries = true;
  mocks.policyData = { accepted: false, revision: "v2", documents };
  render(
    <QueryClientProvider client={queryClient}>
      {subject("en", en, "tutor-policy")}
    </QueryClientProvider>,
  );

  await screen.findByText("English policy.");
  fireEvent.change(
    screen.getByRole("textbox", { name: en.workflows.signature }),
    { target: { value: "Jordan Lin" } },
  );

  // Post-save immediate refresh fails -> shows savedRefreshFailed.
  mocks.policyError = { message: "Temporary outage" };
  fireEvent.click(screen.getByRole("button", { name: en.workflows.accept }));
  await waitFor(() =>
    expect(screen.getByText(en.sessionPlanning.savedRefreshFailed)).toBeTruthy(),
  );

  // Subsequent React Query background refetch resolves with accepted: true.
  mocks.policyError = null;
  mocks.policyData = { accepted: true, revision: "v2", documents };
  await act(async () => {
    await queryClient.refetchQueries({
      queryKey: [["student", "policy"]],
      exact: false,
    });
  });
  await screen.findByRole("button", { name: "current policy" });
  expect(screen.queryByText(en.sessionPlanning.savedRefreshFailed)).toBeNull();

  // A later transient read error must show normal load error copy, never stale savedRefreshFailed.
  mocks.policyError = { message: "Later network error" };
  await act(async () => {
    await queryClient.refetchQueries({
      queryKey: [["student", "policy"]],
      exact: false,
    });
  });
  await waitFor(() =>
    expect(screen.getByRole("alert").textContent).toContain(
      en.workflow.policyLoadError,
    ),
  );
  expect(screen.queryByText(en.sessionPlanning.savedRefreshFailed)).toBeNull();

  // Retrying that ordinary read error must not re-enter trackPostSaveRefresh.
  fireEvent.click(
    screen.getByRole("button", { name: en.workflow.policyRefresh }),
  );
  await waitFor(() => expect(queryClient.isFetching()).toBe(0));
  expect(screen.queryByText(en.sessionPlanning.savedRefreshFailed)).toBeNull();
});

it("clears acceptedRevision and refreshFailed when post-save refresh or a later query returns a newer unaccepted revision", async () => {
  const v3Documents = [
    {
      locale: "en",
      title: "Tutor policy v3",
      body: "Updated v3 rules.",
      version: "v3",
    },
  ];
  mocks.realQueries = true;
  mocks.policyData = { accepted: false, revision: "v2", documents };
  render(
    <QueryClientProvider client={queryClient}>
      {subject("en", en, "tutor-policy")}
    </QueryClientProvider>,
  );

  await screen.findByText("English policy.");
  fireEvent.change(
    screen.getByRole("textbox", { name: en.workflows.signature }),
    { target: { value: "Jordan Lin" } },
  );

  // Immediate post-save refresh returns newer unaccepted revision v3.
  mocks.policyData = {
    accepted: false,
    revision: "v3",
    documents: v3Documents,
  };
  fireEvent.click(screen.getByRole("button", { name: en.workflows.accept }));
  await screen.findByText("Updated v3 rules.");
  expect(screen.queryByText(en.sessionPlanning.savedRefreshFailed)).toBeNull();
  expect(
    screen.getByRole<HTMLInputElement>("textbox", {
      name: en.workflows.signature,
    }).disabled,
  ).toBe(false);
  expect(
    screen.getByRole<HTMLButtonElement>("button", { name: en.workflows.accept })
      .disabled,
  ).toBe(false);

  // A subsequent transient read error on v3 must NOT falsely show savedRefreshFailed.
  mocks.policyError = { message: "Transient v3 outage" };
  await act(async () => {
    await queryClient.refetchQueries({
      queryKey: [["student", "policy"]],
      exact: false,
    });
  });
  await waitFor(() =>
    expect(screen.getByRole("alert").textContent).toContain(
      en.workflow.policyLoadError,
    ),
  );
  expect(screen.queryByText(en.sessionPlanning.savedRefreshFailed)).toBeNull();

  // Retrying that read error while still failing must not stay stuck in trackPostSaveRefresh.
  fireEvent.click(
    screen.getByRole("button", { name: en.workflow.policyRefresh }),
  );
  await waitFor(() => expect(queryClient.isFetching()).toBe(0));
  expect(screen.queryByText(en.sessionPlanning.savedRefreshFailed)).toBeNull();

  // Also verify background-refetch recovery to an even newer revision v4 after a failed refresh.
  mocks.policyError = null;
  mocks.policyData = {
    accepted: false,
    revision: "v3",
    documents: v3Documents,
  };
  fireEvent.click(
    screen.getByRole("button", { name: en.workflow.policyRefresh }),
  );
  await screen.findByText("Updated v3 rules.");
  fireEvent.change(
    screen.getByRole("textbox", { name: en.workflows.signature }),
    { target: { value: "Jordan Lin" } },
  );
  mocks.policyError = { message: "Immediate refresh failed" };
  fireEvent.click(screen.getByRole("button", { name: en.workflows.accept }));
  await waitFor(() =>
    expect(screen.getByText(en.sessionPlanning.savedRefreshFailed)).toBeTruthy(),
  );

  mocks.policyError = null;
  mocks.policyData = {
    accepted: false,
    revision: "v4",
    documents: [
      {
        locale: "en",
        title: "Tutor policy v4",
        body: "Updated v4 rules.",
        version: "v4",
      },
    ],
  };
  await act(async () => {
    await queryClient.refetchQueries({
      queryKey: [["student", "policy"]],
      exact: false,
    });
  });
  await screen.findByText("Updated v4 rules.");
  expect(screen.queryByText(en.sessionPlanning.savedRefreshFailed)).toBeNull();

  mocks.policyError = { message: "Transient v4 outage" };
  await act(async () => {
    await queryClient.refetchQueries({
      queryKey: [["student", "policy"]],
      exact: false,
    });
  });
  await waitFor(() =>
    expect(screen.getByRole("alert").textContent).toContain(
      en.workflow.policyLoadError,
    ),
  );
  expect(screen.queryByText(en.sessionPlanning.savedRefreshFailed)).toBeNull();
});

/** @vitest-environment jsdom */
import { act, cleanup, render, screen } from "@testing-library/react";
import type * as NextIntlModule from "next-intl";
import {
  NextIntlClientProvider,
  useLocale,
  useMessages,
  useTimeZone,
  useTranslations,
  type AbstractIntlMessages,
} from "next-intl";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

const intlState = vi.hoisted(() => ({
  throwMessagesOnce: false,
  throwTimeZoneOnce: false,
}));

vi.mock("next-intl", async (importOriginal) => {
  const actual = await importOriginal<typeof NextIntlModule>();
  return {
    ...actual,
    useMessages: () => {
      if (intlState.throwMessagesOnce) {
        intlState.throwMessagesOnce = false;
        throw new Error("Simulated missing parent messages context");
      }
      return actual.useMessages();
    },
    useTimeZone: () => {
      if (intlState.throwTimeZoneOnce) {
        intlState.throwTimeZoneOnce = false;
        throw new Error("Simulated missing parent time zone context");
      }
      return actual.useTimeZone();
    },
  };
});

import { MergedIntlProvider } from "./merged-intl-provider";
import { getI18nBundleRegistry } from "./apply-overrides";
import { I18N_BUNDLE_RETRY_DELAYS_MS } from "./use-i18n-bundle";

function bundleScripts(bundleId?: string): HTMLScriptElement[] {
  const selector = bundleId
    ? `script[data-i18n-bundle-id="${bundleId}"]`
    : "script[data-i18n-bundle-id]";
  return Array.from(document.head.querySelectorAll<HTMLScriptElement>(selector));
}

function parseJson(raw: string | null): unknown {
  return JSON.parse(raw ?? "{}") as unknown;
}

beforeEach(() => {
  intlState.throwMessagesOnce = false;
  intlState.throwTimeZoneOnce = false;
});

afterEach(() => {
  cleanup();
  for (const script of bundleScripts()) script.remove();
  const registry = getI18nBundleRegistry();
  for (const key of Object.keys(registry)) {
    if (key.startsWith("test-merged:")) delete registry[key];
  }
  vi.useRealTimers();
});

function NestedTranslationProbe() {
  const tCommon = useTranslations("common");
  const tAdmin = useTranslations("admin.panel");
  const locale = useLocale();
  const timeZone = useTimeZone();
  return (
    <div>
      <span data-testid="save">{tCommon("save")}</span>
      <span data-testid="cancel">{tCommon("cancel")}</span>
      <span data-testid="heading">{tAdmin("heading")}</span>
      <span data-testid="subtitle">{tAdmin("subtitle")}</span>
      <span data-testid="locale">{locale}</span>
      <span data-testid="timezone">{timeZone ?? "none"}</span>
    </div>
  );
}

function RawMessagesProbe() {
  const messages = useMessages();
  const locale = useLocale();
  const timeZone = useTimeZone();
  return (
    <div
      data-testid="raw"
      data-locale={locale}
      data-timezone={timeZone ?? ""}
      data-messages={JSON.stringify(messages)}
    />
  );
}

describe("MergedIntlProvider", () => {
  it("recursively merges nested namespaces while overriding targeted leaves and inheriting locale and timeZone", () => {
    const parentMessages: AbstractIntlMessages = {
      common: { save: "Save", cancel: "Cancel" },
      admin: {
        panel: {
          heading: "Parent Heading",
          subtitle: "Parent Subtitle",
        },
        untouched: "Keep Me",
      },
    };
    const routeMessages: AbstractIntlMessages = {
      common: { save: "Save Changes" },
      admin: {
        panel: {
          heading: "Route Heading",
        },
      },
    };
    const parentSnapshot = structuredClone(parentMessages);
    const routeSnapshot = structuredClone(routeMessages);

    render(
      <NextIntlClientProvider
        locale="zh"
        timeZone="Asia/Shanghai"
        messages={parentMessages}
      >
        <MergedIntlProvider messages={routeMessages}>
          <NestedTranslationProbe />
          <RawMessagesProbe />
        </MergedIntlProvider>
      </NextIntlClientProvider>,
    );

    expect(screen.getByTestId("save").textContent).toBe("Save Changes");
    expect(screen.getByTestId("cancel").textContent).toBe("Cancel");
    expect(screen.getByTestId("heading").textContent).toBe("Route Heading");
    expect(screen.getByTestId("subtitle").textContent).toBe("Parent Subtitle");
    expect(screen.getByTestId("locale").textContent).toBe("zh");
    expect(screen.getByTestId("timezone").textContent).toBe("Asia/Shanghai");
    expect(parseJson(screen.getByTestId("raw").getAttribute("data-messages"))).toEqual({
      common: { save: "Save Changes", cancel: "Cancel" },
      admin: {
        panel: {
          heading: "Route Heading",
          subtitle: "Parent Subtitle",
        },
        untouched: "Keep Me",
      },
    });
    expect(parentMessages).toEqual(parentSnapshot);
    expect(routeMessages).toEqual(routeSnapshot);
  });

  it("replaces mismatched leaf, nested object, and array values without recursing into arrays", () => {
    const parentMessages = {
      leafToObject: "plain",
      objectToLeaf: { inner: "nested" },
      arrayReplaced: ["one", "two"],
      objectToArray: { a: "1" },
    } as unknown as AbstractIntlMessages;
    const overrideMessages = {
      leafToObject: { promoted: "yes" },
      objectToLeaf: "flattened",
      arrayReplaced: { keyed: "replaced" },
      objectToArray: ["three"],
    } as unknown as AbstractIntlMessages;

    render(
      <NextIntlClientProvider
        locale="en"
        timeZone="Asia/Shanghai"
        messages={parentMessages}
      >
        <MergedIntlProvider messages={overrideMessages}>
          <RawMessagesProbe />
        </MergedIntlProvider>
      </NextIntlClientProvider>,
    );

    expect(parseJson(screen.getByTestId("raw").getAttribute("data-messages"))).toEqual({
      leafToObject: { promoted: "yes" },
      objectToLeaf: "flattened",
      arrayReplaced: { keyed: "replaced" },
      objectToArray: ["three"],
    });
  });

  it("accumulates namespaces across multiple nested MergedIntlProvider layers", () => {
    render(
      <NextIntlClientProvider
        locale="en"
        timeZone="Europe/Athens"
        messages={{ root: { label: "Root" }, shared: { a: "1", b: "2" } }}
      >
        <MergedIntlProvider
          messages={{ layout: { nav: "Nav" }, shared: { b: "2-layout" } }}
        >
          <MergedIntlProvider
            messages={{ page: { cta: "Submit" }, shared: { c: "3" } }}
          >
            <RawMessagesProbe />
          </MergedIntlProvider>
        </MergedIntlProvider>
      </NextIntlClientProvider>,
    );

    const raw = screen.getByTestId("raw");
    expect(raw.getAttribute("data-locale")).toBe("en");
    expect(raw.getAttribute("data-timezone")).toBe("Europe/Athens");
    expect(parseJson(raw.getAttribute("data-messages"))).toEqual({
      root: { label: "Root" },
      layout: { nav: "Nav" },
      page: { cta: "Submit" },
      shared: { a: "1", b: "2-layout", c: "3" },
    });
  });

  it("preserves parent getMessageFallback and onError handlers for missing translation keys", () => {
    const onError = vi.fn();

    function MissingKeyProbe() {
      const t = useTranslations("route");
      return (
        <div>
          <span data-testid="present">{t("title")}</span>
          <span data-testid="missing">{t("absentKey")}</span>
        </div>
      );
    }

    render(
      <NextIntlClientProvider
        locale="en"
        timeZone="Asia/Shanghai"
        messages={{ parent: { ok: "OK" } }}
        onError={onError}
        getMessageFallback={({ namespace, key }) =>
          `fallback:${namespace ?? "root"}.${key}`
        }
      >
        <MergedIntlProvider messages={{ route: { title: "Route Title" } }}>
          <MissingKeyProbe />
        </MergedIntlProvider>
      </NextIntlClientProvider>,
    );

    expect(screen.getByTestId("present").textContent).toBe("Route Title");
    expect(screen.getByTestId("missing").textContent).toBe(
      "fallback:route.absentKey",
    );
    expect(onError).toHaveBeenCalledTimes(1);
  });

  it("catches parent hook errors and falls back to route-only messages without crashing", () => {
    intlState.throwMessagesOnce = true;
    intlState.throwTimeZoneOnce = true;

    render(
      <NextIntlClientProvider
        locale="en"
        timeZone="Asia/Shanghai"
        messages={{ parentOnly: { secret: "Should not merge after throw" } }}
      >
        <MergedIntlProvider messages={{ route: { title: "Fallback Title" } }}>
          <RawMessagesProbe />
        </MergedIntlProvider>
      </NextIntlClientProvider>,
    );

    const raw = screen.getByTestId("raw");
    expect(raw.getAttribute("data-locale")).toBe("en");
    expect(raw.getAttribute("data-timezone")).toBe("Asia/Shanghai");
    expect(parseJson(raw.getAttribute("data-messages"))).toEqual({
      route: { title: "Fallback Title" },
    });
  });

  it("appends zero script tags when bundleId is already in the registry and merges overrides on top of parent", () => {
    const bundleId = "test-merged:preloaded";
    getI18nBundleRegistry()[bundleId] = {
      route: { title: "Preloaded Route", subtitle: "Sub" },
    };

    render(
      <NextIntlClientProvider
        locale="en"
        timeZone="Asia/Shanghai"
        messages={{ parent: { keep: "Yes" } }}
      >
        <MergedIntlProvider
          bundleId={bundleId}
          scriptUrl="/api/i18n/bundle/en/admin/preloaded"
          overrides={[{ key: "route.title", value: "Overridden Route" }]}
        >
          <RawMessagesProbe />
        </MergedIntlProvider>
      </NextIntlClientProvider>,
    );

    expect(bundleScripts(bundleId)).toHaveLength(0);
    expect(parseJson(screen.getByTestId("raw").getAttribute("data-messages"))).toEqual({
      parent: { keep: "Yes" },
      route: { title: "Overridden Route", subtitle: "Sub" },
    });
  });

  it("recovers from onerror and empty onload by removing failed scripts and retrying with backoff", () => {
    vi.useFakeTimers();
    const bundleId = "test-merged:retry";
    const scriptUrl = "/api/i18n/bundle/zh/admin/retry";

    render(
      <NextIntlClientProvider
        locale="zh"
        timeZone="Asia/Shanghai"
        messages={{ parent: { keep: "保留" } }}
      >
        <MergedIntlProvider
          bundleId={bundleId}
          scriptUrl={scriptUrl}
          overrides={[{ key: "route.title", value: "覆盖标题" }]}
        >
          <RawMessagesProbe />
        </MergedIntlProvider>
      </NextIntlClientProvider>,
    );

    // Attempt 0 fails via onerror.
    expect(bundleScripts(bundleId)).toHaveLength(1);
    act(() => {
      bundleScripts(bundleId)[0]!.onerror?.(new Event("error"));
    });
    expect(bundleScripts(bundleId)).toHaveLength(0);

    // Attempt 1 fires onload without populating registry -> also treated as failure.
    act(() => {
      vi.advanceTimersByTime(I18N_BUNDLE_RETRY_DELAYS_MS[0]);
    });
    expect(bundleScripts(bundleId)).toHaveLength(1);
    act(() => {
      bundleScripts(bundleId)[0]!.onload?.(new Event("load"));
    });
    expect(bundleScripts(bundleId)).toHaveLength(0);

    // Attempt 2 populates registry and merges cleanly with parent + overrides.
    act(() => {
      vi.advanceTimersByTime(I18N_BUNDLE_RETRY_DELAYS_MS[1]);
    });
    const retry2 = bundleScripts(bundleId);
    expect(retry2).toHaveLength(1);
    expect(retry2[0]!.getAttribute("src")).toBe(`${scriptUrl}?retry=2`);

    act(() => {
      getI18nBundleRegistry()[bundleId] = {
        route: { title: "默认标题", body: "正文" },
      };
      retry2[0]!.onload?.(new Event("load"));
    });

    expect(bundleScripts(bundleId)).toHaveLength(0);
    expect(parseJson(screen.getByTestId("raw").getAttribute("data-messages"))).toEqual({
      parent: { keep: "保留" },
      route: { title: "覆盖标题", body: "正文" },
    });
  });

  it("does not mix new-locale overrides onto prior-locale base messages across bundleId switches and removes loaded scripts (#1149)", () => {
    const enId = "test-merged:en-1149";
    const zhId = "test-merged:zh-1149";
    getI18nBundleRegistry()[enId] = {
      route: { title: "EN Route", subtitle: "EN Subtitle" },
    };

    const { rerender } = render(
      <NextIntlClientProvider
        locale="en"
        timeZone="Asia/Shanghai"
        messages={{ common: { ok: "OK" } }}
      >
        <MergedIntlProvider
          bundleId={enId}
          scriptUrl="/api/i18n/bundle/en/admin/en1149"
        >
          <RawMessagesProbe />
        </MergedIntlProvider>
      </NextIntlClientProvider>,
    );

    expect(
      parseJson(screen.getByTestId("raw").getAttribute("data-messages")),
    ).toEqual({
      common: { ok: "OK" },
      route: { title: "EN Route", subtitle: "EN Subtitle" },
    });

    // Switch to uncached zh bundle with override: must NOT apply zh override onto EN route base.
    rerender(
      <NextIntlClientProvider
        locale="zh"
        timeZone="Asia/Shanghai"
        messages={{ common: { ok: "确定" } }}
      >
        <MergedIntlProvider
          bundleId={zhId}
          scriptUrl="/api/i18n/bundle/zh/admin/zh1149"
          overrides={[{ key: "route.title", value: "中文标题（覆盖）" }]}
        >
          <RawMessagesProbe />
        </MergedIntlProvider>
      </NextIntlClientProvider>,
    );

    expect(
      parseJson(screen.getByTestId("raw").getAttribute("data-messages")),
    ).toEqual({
      common: { ok: "确定" },
      route: { title: "EN Route", subtitle: "EN Subtitle" },
    });
    expect(bundleScripts(zhId)).toHaveLength(1);

    act(() => {
      getI18nBundleRegistry()[zhId] = {
        route: { title: "中文标题", subtitle: "中文副标题" },
      };
      bundleScripts(zhId)[0]!.onload?.(new Event("load"));
    });

    expect(bundleScripts(zhId)).toHaveLength(0);
    expect(
      parseJson(screen.getByTestId("raw").getAttribute("data-messages")),
    ).toEqual({
      common: { ok: "确定" },
      route: { title: "中文标题（覆盖）", subtitle: "中文副标题" },
    });
  });

  it("stops retrying after bounded attempts and cleans up pending scripts on unmount", () => {
    vi.useFakeTimers();
    const bundleId = "test-merged:bounded";

    const view = render(
      <NextIntlClientProvider
        locale="en"
        timeZone="Asia/Shanghai"
        messages={{ parent: { ok: "OK" } }}
      >
        <MergedIntlProvider
          bundleId={bundleId}
          scriptUrl="/api/i18n/bundle/en/admin/bounded"
        >
          <RawMessagesProbe />
        </MergedIntlProvider>
      </NextIntlClientProvider>,
    );

    for (const delay of I18N_BUNDLE_RETRY_DELAYS_MS) {
      act(() => {
        bundleScripts(bundleId)[0]!.onerror?.(new Event("error"));
      });
      act(() => {
        vi.advanceTimersByTime(delay);
      });
    }
    act(() => {
      bundleScripts(bundleId)[0]!.onerror?.(new Event("error"));
    });
    act(() => {
      vi.advanceTimersByTime(60_000);
    });
    expect(bundleScripts(bundleId)).toHaveLength(0);

    view.unmount();

    // Mid-flight unmount detaches handlers and removes the pending script.
    const inflightId = "test-merged:unmount-inflight";
    const viewInflight = render(
      <NextIntlClientProvider
        locale="en"
        timeZone="Asia/Shanghai"
        messages={{ parent: { ok: "OK" } }}
      >
        <MergedIntlProvider
          bundleId={inflightId}
          scriptUrl="/api/i18n/bundle/en/admin/inflight"
        >
          <RawMessagesProbe />
        </MergedIntlProvider>
      </NextIntlClientProvider>,
    );
    const pendingScript = bundleScripts(inflightId)[0]!;
    viewInflight.unmount();
    expect(bundleScripts(inflightId)).toHaveLength(0);
    expect(pendingScript.onload).toBeNull();
    expect(pendingScript.onerror).toBeNull();

    // Unmount during retry backoff cancels the scheduled timer.
    const backoffId = "test-merged:unmount-backoff";
    const viewBackoff = render(
      <NextIntlClientProvider
        locale="en"
        timeZone="Asia/Shanghai"
        messages={{ parent: { ok: "OK" } }}
      >
        <MergedIntlProvider
          bundleId={backoffId}
          scriptUrl="/api/i18n/bundle/en/admin/backoff"
        >
          <RawMessagesProbe />
        </MergedIntlProvider>
      </NextIntlClientProvider>,
    );
    act(() => {
      bundleScripts(backoffId)[0]!.onerror?.(new Event("error"));
    });
    viewBackoff.unmount();
    act(() => {
      vi.advanceTimersByTime(60_000);
    });
    expect(bundleScripts(backoffId)).toHaveLength(0);
  });
});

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
import { getI18nBundleRegistry } from "~/i18n/apply-overrides";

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

function parseJson(raw: string | null): unknown {
  return JSON.parse(raw ?? "{}") as unknown;
}

beforeEach(() => {
  intlState.throwMessagesOnce = false;
  intlState.throwTimeZoneOnce = false;
});

afterEach(cleanup);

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

  it("ignores stale previous-locale cachedBundle across bundleId switches and removes injected script nodes", async () => {
    const registry = getI18nBundleRegistry();
    const enId = "merged-en-bundle-1149";
    const zhId = "merged-zh-bundle-1149";
    delete registry[enId];
    delete registry[zhId];

    registry[enId] = {
      route: { title: "EN Route", subtitle: "EN Subtitle" },
    };

    const { rerender, unmount } = render(
      <NextIntlClientProvider
        locale="en"
        timeZone="Asia/Shanghai"
        messages={{ common: { ok: "OK" } }}
      >
        <MergedIntlProvider
          bundleId={enId}
          scriptUrl="/api/i18n/bundle/en/admin/en1149.js"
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

    // Switch to uncached zh bundle with override: EN route base must NOT leak!
    rerender(
      <NextIntlClientProvider
        locale="zh"
        timeZone="Asia/Shanghai"
        messages={{ common: { ok: "确定" } }}
      >
        <MergedIntlProvider
          bundleId={zhId}
          scriptUrl="/api/i18n/bundle/zh/admin/zh1149.js"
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
      route: { title: "中文标题（覆盖）" },
    });

    const script = document.head.querySelector(
      `script[data-shbs-i18n-bundle="${zhId}"]`,
    );
    expect(script).not.toBeNull();

    await act(async () => {
      registry[zhId] = {
        route: { title: "中文标题", subtitle: "中文副标题" },
      };
      script!.dispatchEvent(new Event("load"));
    });

    expect(
      parseJson(screen.getByTestId("raw").getAttribute("data-messages")),
    ).toEqual({
      common: { ok: "确定" },
      route: { title: "中文标题（覆盖）", subtitle: "中文副标题" },
    });
    expect(
      document.head.querySelectorAll(`script[data-shbs-i18n-bundle="${zhId}"]`),
    ).toHaveLength(0);

    unmount();
    delete registry[enId];
    delete registry[zhId];
  });
});

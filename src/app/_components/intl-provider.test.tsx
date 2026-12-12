/** @vitest-environment jsdom */
import { afterEach, describe, expect, it, vi } from "vitest";
import { cleanup, render, screen } from "@testing-library/react";
import { renderToString } from "react-dom/server";
import { hydrateRoot } from "react-dom/client";
import { act } from "react";
import { useTranslations } from "next-intl";
import { getI18nBundleRegistry } from "~/i18n/apply-overrides";
import { I18N_BUNDLE_RETRY_DELAYS_MS } from "~/i18n/use-i18n-bundle";
import { getCompiledClientI18nBundle } from "~/server/i18n/client-bundle";
import { IntlProvider } from "./intl-provider";

function Greeting() {
  const t = useTranslations("common");
  return <span data-testid="label">{t("loading")}</span>;
}

function bundleScripts(bundleId?: string): HTMLScriptElement[] {
  const selector = bundleId
    ? `script[data-i18n-bundle-id="${bundleId}"]`
    : "script[data-i18n-bundle-id]";
  return Array.from(document.head.querySelectorAll<HTMLScriptElement>(selector));
}

afterEach(() => {
  cleanup();
  for (const script of bundleScripts()) script.remove();
  const registry = getI18nBundleRegistry();
  for (const key of Object.keys(registry)) {
    if (key.startsWith("test-intl:")) delete registry[key];
  }
  document.documentElement.removeAttribute("dir");
  document.documentElement.removeAttribute("lang");
  vi.useRealTimers();
});

describe("IntlProvider external bundle SSR bridge", () => {
  it("hydrates with zero mismatch from globalThis.__SHBS_I18N__ and applies DB overrides", async () => {
    const compiled = await getCompiledClientI18nBundle("en", "signed-in");
    const overrides = [{ key: "common.loading", value: "Custom Loading..." }];

    const element = (
      <IntlProvider
        locale="en"
        bundleId={compiled.bundleId}
        scriptUrl={compiled.scriptUrl}
        overrides={overrides}
      >
        <Greeting />
      </IntlProvider>
    );

    const html = renderToString(element);
    expect(html).toContain("Custom Loading...");

    const container = document.createElement("div");
    container.innerHTML = html;
    document.body.appendChild(container);

    const onRecoverableError = vi.fn();
    let root: ReturnType<typeof hydrateRoot> | undefined;
    await act(async () => {
      root = hydrateRoot(container, element, { onRecoverableError });
    });

    expect(onRecoverableError).not.toHaveBeenCalled();
    expect(container.textContent).toBe("Custom Loading...");

    await act(async () => {
      root?.unmount();
    });
    container.remove();
  });
});

describe("IntlProvider RTL direction sync and bundle loader recovery (#1035, #1149)", () => {
  it("synchronizes document.documentElement.dir and lang across client locale transitions", () => {
    const { rerender } = render(
      <IntlProvider locale="en" messages={{ common: { loading: "Loading" } }}>
        <Greeting />
      </IntlProvider>,
    );
    expect(document.documentElement.dir).toBe("ltr");
    expect(document.documentElement.lang).toBe("en");

    rerender(
      <IntlProvider locale="ar" messages={{ common: { loading: "جارٍ التحميل" } }}>
        <Greeting />
      </IntlProvider>,
    );
    expect(document.documentElement.dir).toBe("rtl");
    expect(document.documentElement.lang).toBe("ar");

    rerender(
      <IntlProvider locale="he" messages={{ common: { loading: "טוען" } }}>
        <Greeting />
      </IntlProvider>,
    );
    expect(document.documentElement.dir).toBe("rtl");
    expect(document.documentElement.lang).toBe("he");

    rerender(
      <IntlProvider locale="zh" messages={{ common: { loading: "加载中" } }}>
        <Greeting />
      </IntlProvider>,
    );
    expect(document.documentElement.dir).toBe("ltr");
    expect(document.documentElement.lang).toBe("zh");
  });

  it("appends zero extra script tags when the bundle is already in the registry", () => {
    const bundleId = "test-intl:preloaded";
    getI18nBundleRegistry()[bundleId] = { common: { loading: "Ready" } };

    render(
      <IntlProvider
        locale="en"
        bundleId={bundleId}
        scriptUrl="/api/i18n/bundle/en/public/preloaded"
      >
        <Greeting />
      </IntlProvider>,
    );

    expect(bundleScripts(bundleId)).toHaveLength(0);
    expect(screen.getByTestId("label").textContent).toBe("Ready");
  });

  it("removes failed scripts on onerror, retries after backoff, and renders loaded messages with overrides", () => {
    vi.useFakeTimers();
    const bundleId = "test-intl:retry-error";
    const scriptUrl = "/api/i18n/bundle/zh/public/retryerr";

    render(
      <IntlProvider
        locale="zh"
        bundleId={bundleId}
        scriptUrl={scriptUrl}
        overrides={[{ key: "common.loading", value: "覆盖加载中" }]}
      >
        <Greeting />
      </IntlProvider>,
    );

    const first = bundleScripts(bundleId);
    expect(first).toHaveLength(1);
    expect(first[0]!.getAttribute("src")).toBe(scriptUrl);

    act(() => {
      first[0]!.onerror?.(new Event("error"));
    });
    expect(bundleScripts(bundleId)).toHaveLength(0);

    act(() => {
      vi.advanceTimersByTime(I18N_BUNDLE_RETRY_DELAYS_MS[0] - 1);
    });
    expect(bundleScripts(bundleId)).toHaveLength(0);

    act(() => {
      vi.advanceTimersByTime(1);
    });
    const retry = bundleScripts(bundleId);
    expect(retry).toHaveLength(1);
    expect(retry[0]!.getAttribute("src")).toBe(`${scriptUrl}?retry=1`);

    act(() => {
      getI18nBundleRegistry()[bundleId] = { common: { loading: "加载中" } };
      retry[0]!.onload?.(new Event("load"));
    });
    expect(screen.getByTestId("label").textContent).toBe("覆盖加载中");
    expect(bundleScripts(bundleId)).toHaveLength(0);
  });

  it("treats onload without registry population as a failure, removes the script, and retries", () => {
    vi.useFakeTimers();
    const bundleId = "test-intl:empty-onload";
    const scriptUrl = "/api/i18n/bundle/en/public/empty";

    render(
      <IntlProvider locale="en" bundleId={bundleId} scriptUrl={scriptUrl}>
        <Greeting />
      </IntlProvider>,
    );

    const first = bundleScripts(bundleId);
    expect(first).toHaveLength(1);

    act(() => {
      first[0]!.onload?.(new Event("load"));
    });
    expect(bundleScripts(bundleId)).toHaveLength(0);

    act(() => {
      vi.advanceTimersByTime(I18N_BUNDLE_RETRY_DELAYS_MS[0]);
    });
    const retry = bundleScripts(bundleId);
    expect(retry).toHaveLength(1);

    act(() => {
      getI18nBundleRegistry()[bundleId] = { common: { loading: "Recovered" } };
      retry[0]!.onload?.(new Event("load"));
    });
    expect(screen.getByTestId("label").textContent).toBe("Recovered");
    expect(bundleScripts(bundleId)).toHaveLength(0);
  });

  it("stops retrying after bounded attempts and cleans up timers/scripts on unmount", () => {
    vi.useFakeTimers();
    const bundleId = "test-intl:bounded";
    const scriptUrl = "/api/i18n/bundle/en/public/bounded";

    render(
      <IntlProvider locale="en" bundleId={bundleId} scriptUrl={scriptUrl}>
        <Greeting />
      </IntlProvider>,
    );

    // Initial attempt fails + each configured retry fails.
    for (const delay of I18N_BUNDLE_RETRY_DELAYS_MS) {
      const current = bundleScripts(bundleId);
      expect(current).toHaveLength(1);
      act(() => {
        current[0]!.onerror?.(new Event("error"));
      });
      expect(bundleScripts(bundleId)).toHaveLength(0);
      act(() => {
        vi.advanceTimersByTime(delay);
      });
    }
    // Final retry attempt fails.
    expect(bundleScripts(bundleId)).toHaveLength(1);
    act(() => {
      bundleScripts(bundleId)[0]!.onerror?.(new Event("error"));
    });
    expect(bundleScripts(bundleId)).toHaveLength(0);

    // No further retries after exhaustion.
    act(() => {
      vi.advanceTimersByTime(60_000);
    });
    expect(bundleScripts(bundleId)).toHaveLength(0);

    // Unmount cancellation removes in-flight script and cancels pending retry timer.
    cleanup();
    const unmountId = "test-intl:unmount";
    const view = render(
      <IntlProvider
        locale="en"
        bundleId={unmountId}
        scriptUrl="/api/i18n/bundle/en/public/unmount"
      >
        <Greeting />
      </IntlProvider>,
    );
    const pendingScript = bundleScripts(unmountId)[0]!;
    view.unmount();
    expect(bundleScripts(unmountId)).toHaveLength(0);
    expect(pendingScript.onload).toBeNull();
    expect(pendingScript.onerror).toBeNull();

    const view2 = render(
      <IntlProvider
        locale="en"
        bundleId={unmountId}
        scriptUrl="/api/i18n/bundle/en/public/unmount"
      >
        <Greeting />
      </IntlProvider>,
    );
    act(() => {
      bundleScripts(unmountId)[0]!.onerror?.(new Event("error"));
    });
    view2.unmount();
    act(() => {
      vi.advanceTimersByTime(60_000);
    });
    expect(bundleScripts(unmountId)).toHaveLength(0);
  });

  it("preserves prior-locale messages without mixing new overrides while the next bundle loads, then swaps atomically", () => {
    vi.useFakeTimers();
    const bundleA = "test-intl:bundle-a";
    const bundleB = "test-intl:bundle-b";
    getI18nBundleRegistry()[bundleA] = { common: { loading: "Bundle A" } };

    const { rerender } = render(
      <IntlProvider
        locale="en"
        bundleId={bundleA}
        scriptUrl="/api/i18n/bundle/en/public/a"
      >
        <Greeting />
      </IntlProvider>,
    );
    expect(screen.getByTestId("label").textContent).toBe("Bundle A");

    rerender(
      <IntlProvider
        locale="zh"
        bundleId={bundleB}
        scriptUrl="/api/i18n/bundle/zh/public/b"
        overrides={[{ key: "common.loading", value: "覆盖 B" }]}
      >
        <Greeting />
      </IntlProvider>,
    );
    // Avoid flashing ⟦common.loading⟧ and do not apply zh overrides onto en base while B downloads.
    expect(screen.getByTestId("label").textContent).toBe("Bundle A");

    act(() => {
      getI18nBundleRegistry()[bundleB] = { common: { loading: "Bundle B" } };
      bundleScripts(bundleB)[0]!.onload?.(new Event("load"));
    });
    expect(screen.getByTestId("label").textContent).toBe("覆盖 B");
    expect(bundleScripts(bundleB)).toHaveLength(0);
  });

  it("deduplicates concurrent bundle script loads across mounts and removes injected scripts on load or final unmount (#1149)", () => {
    const bundleId = "test-intl:dedup-1149";
    const scriptUrl = "/api/i18n/bundle/en/public/dedup1149";

    const first = render(
      <IntlProvider locale="en" bundleId={bundleId} scriptUrl={scriptUrl}>
        <Greeting />
      </IntlProvider>,
    );
    const second = render(
      <IntlProvider locale="en" bundleId={bundleId} scriptUrl={scriptUrl}>
        <Greeting />
      </IntlProvider>,
    );

    expect(bundleScripts(bundleId)).toHaveLength(1);

    // Unmounting one consumer keeps the shared script active for the remaining consumer.
    first.unmount();
    expect(bundleScripts(bundleId)).toHaveLength(1);

    // Unmounting the final consumer detaches handlers and removes the script from document.head.
    const pendingScript = bundleScripts(bundleId)[0]!;
    second.unmount();
    expect(bundleScripts(bundleId)).toHaveLength(0);
    expect(pendingScript.onload).toBeNull();
    expect(pendingScript.onerror).toBeNull();

    // Concurrent consumers both receive the loaded catalog and leave zero leaked scripts.
    const third = render(
      <IntlProvider locale="en" bundleId={bundleId} scriptUrl={scriptUrl}>
        <Greeting />
      </IntlProvider>,
    );
    const fourth = render(
      <IntlProvider locale="en" bundleId={bundleId} scriptUrl={scriptUrl}>
        <Greeting />
      </IntlProvider>,
    );
    expect(bundleScripts(bundleId)).toHaveLength(1);

    act(() => {
      getI18nBundleRegistry()[bundleId] = { common: { loading: "Loaded Together" } };
      bundleScripts(bundleId)[0]!.onload?.(new Event("load"));
    });
    expect(bundleScripts(bundleId)).toHaveLength(0);
    expect(screen.getAllByTestId("label").map((el) => el.textContent)).toEqual([
      "Loaded Together",
      "Loaded Together",
    ]);

    third.unmount();
    fourth.unmount();
  });
});

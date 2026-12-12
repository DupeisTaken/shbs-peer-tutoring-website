/** @vitest-environment jsdom */
import { cleanup, render, screen } from "@testing-library/react";
import { afterEach, describe, expect, it, vi } from "vitest";
import { renderToString } from "react-dom/server";
import { hydrateRoot } from "react-dom/client";
import { act } from "react";
import { useTranslations } from "next-intl";
import { getI18nBundleRegistry } from "~/i18n/apply-overrides";
import { getCompiledClientI18nBundle } from "~/server/i18n/client-bundle";
import { IntlProvider } from "./intl-provider";

function Greeting() {
  const t = useTranslations("common");
  return <span data-testid="label">{t("loading")}</span>;
}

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

  afterEach(() => {
    cleanup();
    document.head
      .querySelectorAll("script[data-shbs-i18n-bundle]")
      .forEach((node) => node.remove());
  });

  it("does not leak previous-locale cached base messages across bundleId switches and removes injected script tags", async () => {
    const registry = getI18nBundleRegistry();
    const enId = "test-en-bundle-1149";
    const zhId = "test-zh-bundle-1149";
    delete registry[enId];
    delete registry[zhId];

    registry[enId] = {
      common: { loading: "Loading EN", save: "Save EN" },
    };

    function Probe() {
      const t = useTranslations("common");
      return (
        <div>
          <span data-testid="loading">{t("loading")}</span>
          <span data-testid="save">{t("save")}</span>
        </div>
      );
    }

    const { rerender, unmount } = render(
      <IntlProvider
        locale="en"
        bundleId={enId}
        scriptUrl="/api/i18n/bundle/en/signed-in/en1149.js"
      >
        <Probe />
      </IntlProvider>,
    );

    expect(screen.getByTestId("loading").textContent).toBe("Loading EN");
    expect(screen.getByTestId("save").textContent).toBe("Save EN");

    // Switch to an uncached zh bundle with a partial DB override.
    // Must NOT merge zh overrides onto stale EN base messages!
    rerender(
      <IntlProvider
        locale="zh"
        bundleId={zhId}
        scriptUrl="/api/i18n/bundle/zh/signed-in/zh1149.js"
        overrides={[{ key: "common.loading", value: "加载中（覆盖）" }]}
      >
        <Probe />
      </IntlProvider>,
    );

    expect(screen.getByTestId("loading").textContent).toBe("加载中（覆盖）");
    expect(screen.getByTestId("save").textContent).not.toBe("Save EN");

    const injected = document.head.querySelectorAll(
      `script[data-shbs-i18n-bundle="${zhId}"]`,
    );
    expect(injected).toHaveLength(1);

    // Simulate script execution + load event -> loads zh base and removes <script>.
    await act(async () => {
      registry[zhId] = {
        common: { loading: "加载中", save: "保存" },
      };
      injected[0]!.dispatchEvent(new Event("load"));
    });

    expect(screen.getByTestId("loading").textContent).toBe("加载中（覆盖）");
    expect(screen.getByTestId("save").textContent).toBe("保存");
    expect(
      document.head.querySelectorAll(`script[data-shbs-i18n-bundle="${zhId}"]`),
    ).toHaveLength(0);

    unmount();
    delete registry[enId];
    delete registry[zhId];
  });

  it("deduplicates concurrent bundle script loads and removes script tags on unmount or error", async () => {
    const registry = getI18nBundleRegistry();
    const pendingId = "test-pending-bundle-1149";
    delete registry[pendingId];

    const first = render(
      <IntlProvider
        locale="en"
        bundleId={pendingId}
        scriptUrl="/api/i18n/bundle/en/signed-in/pending1149.js"
      >
        <Greeting />
      </IntlProvider>,
    );
    const second = render(
      <IntlProvider
        locale="en"
        bundleId={pendingId}
        scriptUrl="/api/i18n/bundle/en/signed-in/pending1149.js"
      >
        <Greeting />
      </IntlProvider>,
    );

    expect(
      document.head.querySelectorAll(
        `script[data-shbs-i18n-bundle="${pendingId}"]`,
      ),
    ).toHaveLength(1);

    // Unmounting only one consumer keeps the shared script alive for the second.
    first.unmount();
    expect(
      document.head.querySelectorAll(
        `script[data-shbs-i18n-bundle="${pendingId}"]`,
      ),
    ).toHaveLength(1);

    // Unmounting the final consumer removes the injected <script> from document.head.
    second.unmount();
    expect(
      document.head.querySelectorAll(
        `script[data-shbs-i18n-bundle="${pendingId}"]`,
      ),
    ).toHaveLength(0);

    // Error event also cleans up <script> from document.head.
    const third = render(
      <IntlProvider
        locale="en"
        bundleId={pendingId}
        scriptUrl="/api/i18n/bundle/en/signed-in/pending1149.js"
      >
        <Greeting />
      </IntlProvider>,
    );
    const errScript = document.head.querySelector(
      `script[data-shbs-i18n-bundle="${pendingId}"]`,
    );
    expect(errScript).not.toBeNull();
    await act(async () => {
      errScript!.dispatchEvent(new Event("error"));
    });
    expect(
      document.head.querySelectorAll(
        `script[data-shbs-i18n-bundle="${pendingId}"]`,
      ),
    ).toHaveLength(0);
    third.unmount();
  });
});

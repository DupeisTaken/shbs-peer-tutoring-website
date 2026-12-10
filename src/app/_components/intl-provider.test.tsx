/** @vitest-environment jsdom */
import { describe, expect, it, vi } from "vitest";
import { renderToString } from "react-dom/server";
import { hydrateRoot } from "react-dom/client";
import { act } from "react";
import { useTranslations } from "next-intl";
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
});

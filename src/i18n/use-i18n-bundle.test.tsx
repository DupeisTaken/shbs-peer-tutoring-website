/** @vitest-environment jsdom */
import { useLayoutEffect } from "react";
import { act, cleanup, render, screen } from "@testing-library/react";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { getI18nBundleRegistry } from "./apply-overrides";
import { I18N_BUNDLE_RETRY_DELAYS_MS, useI18nBundle } from "./use-i18n-bundle";

function Probe({
  bundleId,
  scriptUrl,
}: {
  bundleId?: string;
  scriptUrl?: string;
}) {
  const { messages, isCurrent } = useI18nBundle(bundleId, scriptUrl);
  return (
    <div data-testid="messages" data-current={String(isCurrent)}>
      {messages ? JSON.stringify(messages) : "empty"}
    </div>
  );
}

function bundleScripts(bundleId?: string): HTMLScriptElement[] {
  const selector = bundleId
    ? `script[data-i18n-bundle-id="${bundleId}"]`
    : "script[data-i18n-bundle-id]";
  return Array.from(document.head.querySelectorAll<HTMLScriptElement>(selector));
}

beforeEach(() => {
  vi.useFakeTimers();
  for (const script of bundleScripts()) script.remove();
});

afterEach(() => {
  cleanup();
  for (const script of bundleScripts()) script.remove();
  const registry = getI18nBundleRegistry();
  for (const key of Object.keys(registry)) {
    if (key.startsWith("test-hook:")) delete registry[key];
  }
  vi.useRealTimers();
});

describe("useI18nBundle (#1035)", () => {
  it("accelerates a pending retry on window online and allows at most one bounded post-exhaustion online recovery", () => {
    const bundleId = "test-hook:online-recovery";
    const scriptUrl = "/api/i18n/bundle/zh/public/online123";

    render(<Probe bundleId={bundleId} scriptUrl={scriptUrl} />);
    expect(bundleScripts(bundleId)).toHaveLength(1);

    // First attempt fails -> backoff scheduled; firing online runs retry immediately.
    act(() => {
      bundleScripts(bundleId)[0]!.onerror?.(new Event("error"));
    });
    expect(bundleScripts(bundleId)).toHaveLength(0);

    act(() => {
      window.dispatchEvent(new Event("online"));
    });
    expect(bundleScripts(bundleId)).toHaveLength(1);
    expect(bundleScripts(bundleId)[0]!.src).toContain("?retry=1");

    // Exhaust remaining scheduled retries.
    for (const delay of I18N_BUNDLE_RETRY_DELAYS_MS.slice(1)) {
      act(() => {
        bundleScripts(bundleId)[0]!.onerror?.(new Event("error"));
      });
      act(() => {
        vi.advanceTimersByTime(delay);
      });
      expect(bundleScripts(bundleId)).toHaveLength(1);
    }

    // Final scheduled retry fails -> exhausted.
    act(() => {
      bundleScripts(bundleId)[0]!.onerror?.(new Event("error"));
    });
    expect(bundleScripts(bundleId)).toHaveLength(0);

    // One bounded online recovery attempt is allowed after exhaustion.
    act(() => {
      window.dispatchEvent(new Event("online"));
    });
    expect(bundleScripts(bundleId)).toHaveLength(1);

    // If that post-exhaustion recovery fails, further online events never loop infinitely.
    act(() => {
      bundleScripts(bundleId)[0]!.onerror?.(new Event("error"));
    });
    expect(bundleScripts(bundleId)).toHaveLength(0);

    act(() => {
      window.dispatchEvent(new Event("online"));
      vi.advanceTimersByTime(60_000);
    });
    expect(bundleScripts(bundleId)).toHaveLength(0);
    expect(screen.getByTestId("messages").textContent).toBe("empty");
  });

  it("adopts a bundle that lands in the registry between render and effect commit without appending a script", async () => {
    const bundleId = "test-hook:pre-effect";
    const scriptUrl = "/api/i18n/bundle/en/public/preeffect";

    function RegistryPopulator() {
      // Runs synchronously before passive useEffect commits, simulating a script
      // that finishes right after render() read undefined from the registry.
      useLayoutEffect(() => {
        getI18nBundleRegistry()[bundleId] = { common: { ok: "Adopted" } };
      }, []);
      return null;
    }

    render(
      <>
        <Probe bundleId={bundleId} scriptUrl={scriptUrl} />
        <RegistryPopulator />
      </>,
    );

    await act(async () => {
      await Promise.resolve();
    });
    expect(bundleScripts(bundleId)).toHaveLength(0);
    expect(screen.getByTestId("messages").textContent).toBe(
      JSON.stringify({ common: { ok: "Adopted" } }),
    );
  });

  it("removes completed scripts on load and deduplicates concurrent hook mounts (#1149)", () => {
    const bundleId = "test-hook:dedup-cleanup";
    const scriptUrl = "/api/i18n/bundle/zh/public/dedup1149";

    const first = render(<Probe bundleId={bundleId} scriptUrl={scriptUrl} />);
    const second = render(<Probe bundleId={bundleId} scriptUrl={scriptUrl} />);

    const scripts = bundleScripts(bundleId);
    expect(scripts).toHaveLength(1);

    // Unmounting one subscriber keeps the shared in-flight script alive.
    first.unmount();
    expect(bundleScripts(bundleId)).toHaveLength(1);

    // Completing the load notifies the remaining subscriber and removes the script node.
    const loadedScript = bundleScripts(bundleId)[0]!;
    act(() => {
      getI18nBundleRegistry()[bundleId] = { common: { ok: "Done" } };
      loadedScript.onload?.(new Event("load"));
    });

    expect(bundleScripts(bundleId)).toHaveLength(0);
    expect(loadedScript.onload).toBeNull();
    expect(loadedScript.onerror).toBeNull();
    expect(screen.getByTestId("messages").textContent).toBe(
      JSON.stringify({ common: { ok: "Done" } }),
    );
    expect(screen.getByTestId("messages").getAttribute("data-current")).toBe(
      "true",
    );

    second.unmount();
  });
});

/** @vitest-environment jsdom */
import { lazy, Suspense, useEffect, useState } from "react";
import { createPortal } from "react-dom";
import dynamic from "next/dynamic";
import { afterEach, describe, expect, it, vi } from "vitest";
import {
  act,
  cleanup,
  fireEvent,
  render,
  screen,
  within,
} from "@testing-library/react";
import { NextIntlClientProvider } from "next-intl";
import en from "../../../../messages/en.json";
import { ProfileDialog } from "../profile-dialog";
import {
  DynamicChunkBoundary,
  DynamicLoadingStatus,
} from "./dynamic-boundary";

afterEach(() => {
  cleanup();
  vi.restoreAllMocks();
});

describe("DynamicChunkBoundary & DynamicLoadingStatus", () => {
  it("contains delayed dynamic imports locally without suspending to an outer route Suspense boundary", async () => {
    let resolveChunk!: (mod: { default: () => React.ReactNode }) => void;
    const Delayed = dynamic(
      () =>
        new Promise<{ default: () => React.ReactNode }>((resolve) => {
          resolveChunk = resolve;
        }),
      { loading: (props) => <DynamicLoadingStatus {...props} /> },
    );

    render(
      <NextIntlClientProvider locale="en" messages={en} timeZone="UTC">
        <Suspense
          fallback={
            <div data-testid="outer-route-fallback">Route Loading</div>
          }
        >
          <div data-testid="enclosing-workspace">Workspace Visible</div>
          <DynamicChunkBoundary
            initialLoader={Delayed}
            render={(Loaded) => <Loaded />}
          />
        </Suspense>
      </NextIntlClientProvider>,
    );

    // Outer route Suspense fallback must NOT replace the workspace while chunk is loading.
    expect(screen.getByTestId("enclosing-workspace")).toBeTruthy();
    expect(screen.queryByTestId("outer-route-fallback")).toBeNull();
    expect(screen.getByRole("status").textContent).toBe(en.common.loading);

    await act(async () => {
      resolveChunk({
        default: () => <div data-testid="loaded-chunk">Loaded Content</div>,
      });
    });

    expect(await screen.findByTestId("loaded-chunk")).toBeTruthy();
    expect(screen.getByTestId("enclosing-workspace")).toBeTruthy();
  });

  it("contains rejected dynamic imports locally and recovers on Retry without unmounting enclosing UI", async () => {
    const consoleError = vi
      .spyOn(console, "error")
      .mockImplementation(() => undefined);
    let attempts = 0;
    const createLoader = () =>
      dynamic(
        () => {
          attempts += 1;
          if (attempts === 1) {
            return Promise.reject(new Error("ChunkLoadError: network down"));
          }
          return Promise.resolve({
            default: () => (
              <div data-testid="recovered-chunk">Recovered Content</div>
            ),
          });
        },
        { loading: (props) => <DynamicLoadingStatus {...props} /> },
      );

    const InitialFlaky = createLoader();
    const onClose = vi.fn();

    render(
      <NextIntlClientProvider locale="en" messages={en} timeZone="UTC">
        <div data-testid="enclosing-dialog">Dialog Shell</div>
        <DynamicChunkBoundary
          initialLoader={InitialFlaky}
          createLoader={createLoader}
          onClose={onClose}
          render={(Loaded) => <Loaded />}
        />
      </NextIntlClientProvider>,
    );

    const alert = await screen.findByRole("alert");
    expect(alert.textContent).toContain(en.uiPatterns.loadFailed);
    expect(screen.getByTestId("enclosing-dialog")).toBeTruthy();

    fireEvent.click(screen.getByRole("button", { name: en.uiPatterns.retry }));
    expect(await screen.findByTestId("recovered-chunk")).toBeTruthy();
    expect(attempts).toBe(2);
    expect(screen.queryByRole("alert")).toBeNull();
    expect(onClose).not.toHaveBeenCalled();
    consoleError.mockRestore();
  });

  it("catches React.lazy chunk rejections (App Router runtime) and retries with a fresh loader", async () => {
    const consoleError = vi
      .spyOn(console, "error")
      .mockImplementation(() => undefined);
    let attempts = 0;
    const createLazy = () =>
      lazy(() => {
        attempts += 1;
        if (attempts === 1) {
          return Promise.reject(new Error("LazyChunkError"));
        }
        return Promise.resolve({
          default: () => <div data-testid="lazy-recovered">Lazy OK</div>,
        });
      });

    const InitialLazy = createLazy();
    render(
      <NextIntlClientProvider locale="en" messages={en} timeZone="UTC">
        <div data-testid="outer-shell">Outer Shell</div>
        <DynamicChunkBoundary
          initialLoader={InitialLazy}
          createLoader={createLazy}
          render={(LoadedLazy) => (
            <Suspense fallback={<DynamicLoadingStatus />}>
              <LoadedLazy />
            </Suspense>
          )}
        />
      </NextIntlClientProvider>,
    );

    const alert = await screen.findByRole("alert");
    expect(alert.textContent).toContain(en.uiPatterns.loadFailed);
    expect(screen.getByTestId("outer-shell")).toBeTruthy();

    fireEvent.click(screen.getByRole("button", { name: en.uiPatterns.retry }));
    expect(await screen.findByTestId("lazy-recovered")).toBeTruthy();
    expect(attempts).toBe(2);
    consoleError.mockRestore();
  });

  it("isolates retry replacement loaders per boundary so retrying one sibling never remounts a recovered sibling", async () => {
    const consoleError = vi
      .spyOn(console, "error")
      .mockImplementation(() => undefined);
    let failInitial = true;

    function StatefulWidget({ label }: { label: string }) {
      const [count, setCount] = useState(0);
      return (
        <div data-testid={`widget-${label}`}>
          <span data-testid={`count-${label}`}>{count}</span>
          <button
            type="button"
            onClick={() => setCount((value) => value + 1)}
          >
            Increment {label}
          </button>
        </div>
      );
    }

    const createLazyWidget = () =>
      lazy(() => {
        if (failInitial) {
          return Promise.reject(new Error("InitialChunkFailure"));
        }
        return Promise.resolve({ default: StatefulWidget });
      });

    const InitialWidget = createLazyWidget();

    function TwoSiblings({ tick }: { tick: number }) {
      return (
        <div data-tick={tick}>
          <div data-testid="slot-a">
            <DynamicChunkBoundary
              initialLoader={InitialWidget}
              createLoader={createLazyWidget}
              render={(Loaded) => (
                <Suspense fallback={<DynamicLoadingStatus />}>
                  <Loaded label="a" />
                </Suspense>
              )}
            />
          </div>
          <div data-testid="slot-b">
            <DynamicChunkBoundary
              initialLoader={InitialWidget}
              createLoader={createLazyWidget}
              render={(Loaded) => (
                <Suspense fallback={<DynamicLoadingStatus />}>
                  <Loaded label="b" />
                </Suspense>
              )}
            />
          </div>
        </div>
      );
    }

    const { rerender } = render(
      <NextIntlClientProvider locale="en" messages={en} timeZone="UTC">
        <TwoSiblings tick={0} />
      </NextIntlClientProvider>,
    );

    const slotA = screen.getByTestId("slot-a");
    const slotB = screen.getByTestId("slot-b");
    expect(await within(slotA).findByRole("alert")).toBeTruthy();
    expect(await within(slotB).findByRole("alert")).toBeTruthy();

    // Recover sibling A first and mutate its local state 0 -> 1.
    failInitial = false;
    fireEvent.click(
      within(slotA).getByRole("button", { name: en.uiPatterns.retry }),
    );
    expect(await within(slotA).findByTestId("widget-a")).toBeTruthy();
    fireEvent.click(screen.getByRole("button", { name: "Increment a" }));
    expect(screen.getByTestId("count-a").textContent).toBe("1");

    // Retry sibling B and force a parent rerender; sibling A must keep count === 1.
    fireEvent.click(
      within(slotB).getByRole("button", { name: en.uiPatterns.retry }),
    );
    expect(await within(slotB).findByTestId("widget-b")).toBeTruthy();

    rerender(
      <NextIntlClientProvider locale="en" messages={en} timeZone="UTC">
        <TwoSiblings tick={1} />
      </NextIntlClientProvider>,
    );

    expect(screen.getByTestId("count-a").textContent).toBe("1");
    expect(screen.getByTestId("count-b").textContent).toBe("0");
    consoleError.mockRestore();
  });

  it("mounts a single dismissible dialog immediately while a deferred editor loads, cancels cleanly on Escape, and ignores late resolution", async () => {
    type DeferredEditorProps = {
      targetId: string;
      portalTarget: Element | null;
      onReady: () => void;
    };
    let resolveChunk!: (mod: {
      default: (props: DeferredEditorProps) => React.ReactNode;
    }) => void;

    const createEditor = () =>
      dynamic<DeferredEditorProps>(
        () =>
          new Promise((resolve) => {
            resolveChunk = resolve;
          }),
        { loading: (props) => <DynamicLoadingStatus {...props} /> },
      );
    const InitialEditor = createEditor();

    function DialogEditorHarness() {
      const [activeTarget, setActiveTarget] = useState<string | null>(null);
      const [open, setOpen] = useState(false);
      const [ready, setReady] = useState(false);
      const [host, setHost] = useState<HTMLDivElement | null>(null);

      const handleClose = () => {
        setOpen(false);
        if (!ready) {
          setActiveTarget(null);
        }
      };

      return (
        <div>
          <button
            type="button"
            onClick={() => {
              setActiveTarget("target-a");
              setReady(false);
              setOpen(true);
            }}
          >
            Open A
          </button>
          <button
            type="button"
            onClick={() => {
              setActiveTarget("target-b");
              setReady(false);
              setOpen(true);
            }}
          >
            Open B
          </button>
          {activeTarget && open && (
            <ProfileDialog title={`Edit ${activeTarget}`} onClose={handleClose}>
              <div ref={setHost} />
            </ProfileDialog>
          )}
          {activeTarget && (
            <DynamicChunkBoundary
              initialLoader={InitialEditor}
              createLoader={createEditor}
              portalTarget={open ? host : null}
              requirePortal
              render={(LoadedEditor) => (
                <LoadedEditor
                  key={activeTarget}
                  targetId={activeTarget}
                  portalTarget={open ? host : null}
                  onReady={() => setReady(true)}
                />
              )}
            />
          )}
        </div>
      );
    }

    render(
      <NextIntlClientProvider locale="en" messages={en} timeZone="UTC">
        <DialogEditorHarness />
      </NextIntlClientProvider>,
    );

    const openA = screen.getByRole("button", { name: "Open A" });
    openA.focus();
    fireEvent.click(openA);

    // One dismissible dialog mounts immediately with local loading status inside it.
    const dialogs = document.querySelectorAll("dialog");
    expect(dialogs).toHaveLength(1);
    expect(within(dialogs[0]!).getByRole("status").textContent).toBe(
      en.common.loading,
    );

    // Escape cancels the pending opening cleanly before the chunk resolves.
    fireEvent(dialogs[0]!, new Event("cancel", { cancelable: true }));
    expect(document.querySelectorAll("dialog")).toHaveLength(0);

    // Late resolution after cancellation must NOT reopen a dialog or steal focus.
    const openB = screen.getByRole("button", { name: "Open B" });
    openB.focus();
    await act(async () => {
      resolveChunk({
        default: function LoadedForm({
          targetId,
          portalTarget,
          onReady,
        }: DeferredEditorProps) {
          useEffect(() => {
            onReady();
          }, [onReady]);
          if (!portalTarget) return null;
          return createPortal(
            <input
              data-testid={`input-${targetId}`}
              ref={(el) => el?.focus()}
            />,
            portalTarget,
          );
        },
      });
    });
    expect(document.querySelectorAll("dialog")).toHaveLength(0);
    expect(document.activeElement).toBe(openB);

    // Opening target B mounts one dialog and renders target B directly inside it.
    fireEvent.click(openB);
    expect(document.querySelectorAll("dialog")).toHaveLength(1);
    expect(await screen.findByTestId("input-target-b")).toBeTruthy();
    expect(document.querySelectorAll("dialog")).toHaveLength(1);
  });

  it("preserves recovered React.lazy loader across unmount and reopen, and refreshes failed loaders closed without retry", async () => {
    const consoleError = vi
      .spyOn(console, "error")
      .mockImplementation(() => undefined);

    // Case 1: Fail -> Retry succeeds -> unmount -> reopen stays recovered without re-failing.
    let recoveryAttempts = 0;
    const createRecoverable = () =>
      lazy(() => {
        recoveryAttempts += 1;
        if (recoveryAttempts === 1) {
          return Promise.reject(new Error("TransientChunkError"));
        }
        return Promise.resolve({
          default: () => <div data-testid="reopened-ok">Recovered</div>,
        });
      });
    const InitialRecoverable = createRecoverable();

    function ReopenHarness({ open }: { open: boolean }) {
      return open ? (
        <DynamicChunkBoundary
          initialLoader={InitialRecoverable}
          createLoader={createRecoverable}
          render={(Loaded) => (
            <Suspense fallback={<DynamicLoadingStatus />}>
              <Loaded />
            </Suspense>
          )}
        />
      ) : null;
    }

    const { rerender } = render(
      <NextIntlClientProvider locale="en" messages={en} timeZone="UTC">
        <ReopenHarness open />
      </NextIntlClientProvider>,
    );

    expect(await screen.findByRole("alert")).toBeTruthy();
    fireEvent.click(screen.getByRole("button", { name: en.uiPatterns.retry }));
    expect(await screen.findByTestId("reopened-ok")).toBeTruthy();
    expect(recoveryAttempts).toBe(2);

    // Unmount and reopen: must reuse the recovered loader without hitting the initial rejection.
    rerender(
      <NextIntlClientProvider locale="en" messages={en} timeZone="UTC">
        <ReopenHarness open={false} />
      </NextIntlClientProvider>,
    );
    expect(screen.queryByTestId("reopened-ok")).toBeNull();

    rerender(
      <NextIntlClientProvider locale="en" messages={en} timeZone="UTC">
        <ReopenHarness open />
      </NextIntlClientProvider>,
    );
    expect(await screen.findByTestId("reopened-ok")).toBeTruthy();
    expect(screen.queryByRole("alert")).toBeNull();
    expect(recoveryAttempts).toBe(2);

    // Case 2: Fail -> unmount WITHOUT clicking retry -> reopen creates a fresh loader and succeeds.
    let dismissAttempts = 0;
    const createDismissable = () =>
      lazy(() => {
        dismissAttempts += 1;
        if (dismissAttempts === 1) {
          return Promise.reject(new Error("DismissedChunkError"));
        }
        return Promise.resolve({
          default: () => (
            <div data-testid="reopened-after-dismiss">Fresh Load</div>
          ),
        });
      });
    const InitialDismissable = createDismissable();

    function DismissReopenHarness({ open }: { open: boolean }) {
      return open ? (
        <DynamicChunkBoundary
          initialLoader={InitialDismissable}
          createLoader={createDismissable}
          render={(Loaded) => (
            <Suspense fallback={<DynamicLoadingStatus />}>
              <Loaded />
            </Suspense>
          )}
        />
      ) : null;
    }

    rerender(
      <NextIntlClientProvider locale="en" messages={en} timeZone="UTC">
        <DismissReopenHarness open />
      </NextIntlClientProvider>,
    );
    expect(await screen.findByRole("alert")).toBeTruthy();

    rerender(
      <NextIntlClientProvider locale="en" messages={en} timeZone="UTC">
        <DismissReopenHarness open={false} />
      </NextIntlClientProvider>,
    );
    rerender(
      <NextIntlClientProvider locale="en" messages={en} timeZone="UTC">
        <DismissReopenHarness open />
      </NextIntlClientProvider>,
    );
    expect(await screen.findByTestId("reopened-after-dismiss")).toBeTruthy();
    expect(dismissAttempts).toBe(2);
    consoleError.mockRestore();
  });

  it("moves focus to the enclosing open modal dialog when retrying from a focused Retry button", async () => {
    const consoleError = vi
      .spyOn(console, "error")
      .mockImplementation(() => undefined);
    let attempts = 0;
    const createLoader = () =>
      lazy(() => {
        attempts += 1;
        if (attempts === 1) {
          return Promise.reject(new Error("ModalChunkLoadError"));
        }
        return Promise.resolve({
          default: () => (
            <div data-testid="modal-chunk-recovered">Recovered inside modal</div>
          ),
        });
      });
    const Initial = createLoader();

    render(
      <NextIntlClientProvider locale="en" messages={en} timeZone="UTC">
        <dialog open tabIndex={-1} data-testid="host-dialog">
          <DynamicChunkBoundary
            initialLoader={Initial}
            createLoader={createLoader}
            render={(Loaded) => (
              <Suspense fallback={<DynamicLoadingStatus />}>
                <Loaded />
              </Suspense>
            )}
          />
        </dialog>
      </NextIntlClientProvider>,
    );

    const dialog = screen.getByTestId("host-dialog");
    const retryButton = await screen.findByRole("button", {
      name: en.uiPatterns.retry,
    });
    act(() => {
      retryButton.focus();
    });
    expect(document.activeElement).toBe(retryButton);

    fireEvent.click(retryButton);
    expect(document.activeElement).toBe(dialog);
    expect(await screen.findByTestId("modal-chunk-recovered")).toBeTruthy();
    expect(document.activeElement).toBe(dialog);
    consoleError.mockRestore();
  });

  it("falls through to an inner focusable region when an enclosing dialog lacks tabIndex", async () => {
    const consoleError = vi
      .spyOn(console, "error")
      .mockImplementation(() => undefined);
    let attempts = 0;
    const createLoader = () =>
      lazy(() => {
        attempts += 1;
        if (attempts === 1) {
          return Promise.reject(new Error("RegionChunkLoadError"));
        }
        return Promise.resolve({
          default: () => (
            <div data-testid="region-chunk-recovered">Recovered in region</div>
          ),
        });
      });
    const Initial = createLoader();

    render(
      <NextIntlClientProvider locale="en" messages={en} timeZone="UTC">
        <dialog open data-testid="non-focusable-dialog">
          <div role="region" tabIndex={0} data-testid="inner-region">
            <DynamicChunkBoundary
              initialLoader={Initial}
              createLoader={createLoader}
              render={(Loaded) => (
                <Suspense fallback={<DynamicLoadingStatus />}>
                  <Loaded />
                </Suspense>
              )}
            />
          </div>
        </dialog>
      </NextIntlClientProvider>,
    );

    const innerRegion = screen.getByTestId("inner-region");
    const retryButton = await screen.findByRole("button", {
      name: en.uiPatterns.retry,
    });
    act(() => {
      retryButton.focus();
    });
    expect(document.activeElement).toBe(retryButton);

    fireEvent.click(retryButton);
    expect(document.activeElement).toBe(innerRegion);
    expect(await screen.findByTestId("region-chunk-recovered")).toBeTruthy();
    expect(document.activeElement).toBe(innerRegion);
    consoleError.mockRestore();
  });
});

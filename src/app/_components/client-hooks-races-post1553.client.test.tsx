// @vitest-environment jsdom
import { useLayoutEffect, useRef, useState } from "react";
import {
  act,
  cleanup,
  fireEvent,
  render,
  renderHook,
  screen,
} from "@testing-library/react";
import { NextIntlClientProvider } from "next-intl";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import en from "../../../messages/en.json";
import { getI18nBundleRegistry } from "~/i18n/apply-overrides";
import { useI18nBundle } from "~/i18n/use-i18n-bundle";
import type { AnchoredConfirmation } from "~/lib/confirmation-timing";
import { MAX_SCHEDULED_WAKEUP_DELAY_MS } from "~/lib/idle-poll";
import { useUserSuspension } from "~/app/(admin)/admin/users/use-user-suspension";
import { useHistoryReadDenial } from "~/app/history/use-history-read-denial";
import {
  useSignupSubmission,
  type CapturedSignupSubmission,
} from "~/app/signup/use-signup-submission";
import { Pager } from "./ui/pager";
import { SummaryTable } from "./ui/summary-table";
import { useCustomScrollThumb } from "./ui/use-custom-scroll-thumb";
import { useConfirmationClock } from "./use-confirmation-clock";
import { useConfirmationSubmission } from "./use-confirmation-submission";
import { useNotificationRecordReveal } from "./use-notification-record-reveal";
import { usePrefilledField } from "./use-prefilled-field";
import { useProfileReloadFocus } from "./use-profile-reload-focus";
import { useSchedulePollSync } from "./use-schedule-poll-sync";
import { useServerBoundaryClockState } from "./use-server-clock";
import { useVersionedDraft } from "./use-versioned-snapshot";

function createDeferred<T>() {
  let resolve!: (value: T | PromiseLike<T>) => void;
  let reject!: (reason?: unknown) => void;
  const promise = new Promise<T>((res, rej) => {
    resolve = res;
    reject = rej;
  });
  return { promise, resolve, reject };
}

const trpcMocks = vi.hoisted(() => ({
  // Signup mocks
  submitSurvey: vi.fn(),
  submitSurveyReset: vi.fn(),
  submitSurveyPending: false,
  submitSurveyError: null as { message?: string } | null,
  submitSignedIn: vi.fn(),
  submitSignedInReset: vi.fn(),
  submitSignedInPending: false,
  submitSignedInError: null as { message?: string } | null,
  signupReceipt: vi.fn(),
  signupReceiptReset: vi.fn(),
  signupReceiptError: null as { message?: string } | null,
  signedInReceipt: vi.fn(),
  signedInReceiptReset: vi.fn(),
  signedInReceiptError: null as { message?: string } | null,
  captchaRun: vi.fn(),
  captchaPending: false,
  // User suspension mocks
  suspendMutate: vi.fn(),
  suspendReset: vi.fn(),
  suspendPending: false,
  suspendError: null as { data?: { code?: string; approvalId?: string } } | null,
  suspendOnSuccess: undefined as undefined | (() => Promise<boolean> | void),
  suspendOnSettled: undefined as undefined | (() => void),
  reinstateMutateAsync: vi.fn(),
  reinstateReset: vi.fn(),
  reinstateError: null as { data?: { code?: string; approvalId?: string } } | null,
  invalidateAccounts: vi.fn(),
  invalidateAppeals: vi.fn(),
}));

vi.mock("~/app/_components/signup-captcha", () => ({
  useSignupCaptcha: () => ({
    run: trpcMocks.captchaRun,
    pending: trpcMocks.captchaPending,
    panel: null,
  }),
}));

vi.mock("~/trpc/react", () => ({
  api: {
    useUtils: () => ({
      admin: {
        accounts: { invalidate: trpcMocks.invalidateAccounts },
        appeals: { invalidate: trpcMocks.invalidateAppeals },
      },
      sessionPlanning: {
        agenda: { invalidate: vi.fn() },
        history: { invalidate: vi.fn() },
      },
      program: {
        schoolCalendar: { invalidate: vi.fn() },
        calendar: { invalidate: vi.fn() },
      },
    }),
    tutee: {
      submitSurvey: {
        useMutation: () => ({
          mutateAsync: trpcMocks.submitSurvey,
          reset: trpcMocks.submitSurveyReset,
          isPending: trpcMocks.submitSurveyPending,
          error: trpcMocks.submitSurveyError,
        }),
      },
      submitSignedInSurvey: {
        useMutation: () => ({
          mutateAsync: trpcMocks.submitSignedIn,
          reset: trpcMocks.submitSignedInReset,
          isPending: trpcMocks.submitSignedInPending,
          error: trpcMocks.submitSignedInError,
        }),
      },
      signupReceipt: {
        useMutation: () => ({
          mutateAsync: trpcMocks.signupReceipt,
          reset: trpcMocks.signupReceiptReset,
          error: trpcMocks.signupReceiptError,
        }),
      },
      signedInSignupReceipt: {
        useMutation: () => ({
          mutateAsync: trpcMocks.signedInReceipt,
          reset: trpcMocks.signedInReceiptReset,
          error: trpcMocks.signedInReceiptError,
        }),
      },
    },
    admin: {
      suspendUser: {
        useMutation: (opts?: {
          onSuccess?: () => Promise<boolean> | void;
          onSettled?: () => void;
        }) => {
          trpcMocks.suspendOnSuccess = opts?.onSuccess;
          trpcMocks.suspendOnSettled = opts?.onSettled;
          return {
            mutate: trpcMocks.suspendMutate,
            reset: trpcMocks.suspendReset,
            isPending: trpcMocks.suspendPending,
            error: trpcMocks.suspendError,
          };
        },
      },
      reinstateUser: {
        useMutation: () => ({
          mutateAsync: trpcMocks.reinstateMutateAsync,
          reset: trpcMocks.reinstateReset,
          error: trpcMocks.reinstateError,
        }),
      },
    },
  },
}));

beforeEach(() => {
  vi.clearAllMocks();
  trpcMocks.submitSurveyPending = false;
  trpcMocks.submitSurveyError = null;
  trpcMocks.submitSignedInPending = false;
  trpcMocks.submitSignedInError = null;
  trpcMocks.signupReceiptError = null;
  trpcMocks.signedInReceiptError = null;
  trpcMocks.captchaPending = false;
  trpcMocks.captchaRun.mockImplementation(
    (work: (grant?: string) => Promise<unknown>) => work("grant-1"),
  );
  trpcMocks.suspendPending = false;
  trpcMocks.suspendError = null;
  trpcMocks.reinstateError = null;
  trpcMocks.suspendOnSuccess = undefined;
  trpcMocks.suspendOnSettled = undefined;
  trpcMocks.invalidateAccounts.mockResolvedValue(undefined);
  trpcMocks.invalidateAppeals.mockResolvedValue(undefined);
});

afterEach(() => {
  cleanup();
  vi.useRealTimers();
  vi.restoreAllMocks();
  vi.unstubAllGlobals();
  for (const script of Array.from(
    document.head.querySelectorAll("script[data-i18n-bundle-id]"),
  )) {
    script.remove();
  }
  const registry = getI18nBundleRegistry();
  for (const key of Object.keys(registry)) {
    if (key.startsWith("race-test:")) delete registry[key];
  }
});

describe("1. useConfirmationSubmission races: stale promise release & unmount guard", () => {
  it("prevents a late-settling promise from attempt #1 from unlocking attempt #2 or firing onDeclined", async () => {
    const first = createDeferred<{ admitted: false }>();
    const second = createDeferred<string>();
    const onDeclined1 = vi.fn();
    const onDeclined2 = vi.fn();

    const { result, rerender } = renderHook(
      ({ busy, error }: { busy: boolean; error?: string }) =>
        useConfirmationSubmission(busy, error),
      { initialProps: { busy: false, error: undefined as string | undefined } },
    );

    // Attempt #1 admitted; same-turn duplicate is synchronously blocked.
    act(() => {
      expect(
        result.current.run(() => first.promise, { onDeclined: onDeclined1 }),
      ).toBe(true);
      expect(result.current.run(() => second.promise)).toBe(false);
    });
    expect(result.current.admitted).toBe(true);

    // Parent error transitions busy true -> false with error, releasing lock for Retry before p1 settles.
    rerender({ busy: true, error: undefined });
    rerender({ busy: false, error: "Conflict" });
    expect(result.current.admitted).toBe(false);

    // Attempt #2 starts immediately on Retry.
    act(() => {
      expect(
        result.current.run(() => second.promise, { onDeclined: onDeclined2 }),
      ).toBe(true);
    });
    expect(result.current.admitted).toBe(true);

    // Now stale promise #1 resolves `{ admitted: false }`! Attempt #2 MUST remain locked.
    await act(async () => {
      first.resolve({ admitted: false });
      await Promise.resolve();
    });
    expect(result.current.admitted).toBe(true);
    expect(result.current.submitted.current).toBe(true);
    expect(onDeclined1).not.toHaveBeenCalled();
    expect(onDeclined2).not.toHaveBeenCalled();

    // A third click while attempt #2 is still in flight MUST be rejected.
    const thirdCb = vi.fn();
    act(() => {
      expect(result.current.run(thirdCb)).toBe(false);
    });
    expect(thirdCb).not.toHaveBeenCalled();

    // Rejecting attempt #2 properly releases lock.
    await act(async () => {
      second.reject(new Error("Attempt 2 failed"));
      await Promise.resolve();
    });
    expect(result.current.admitted).toBe(false);
    expect(result.current.submitted.current).toBe(false);
  });

  it("ignores late rejection from attempt #1 after retry #2 started and suppresses onDeclined after unmount", async () => {
    const p1 = createDeferred<void>();
    const p2 = createDeferred<void>();
    const { result, rerender, unmount } = renderHook(
      ({ busy, error }: { busy: boolean; error?: string }) =>
        useConfirmationSubmission(busy, error),
      { initialProps: { busy: false, error: undefined as string | undefined } },
    );

    act(() => {
      expect(result.current.run(() => p1.promise)).toBe(true);
    });
    rerender({ busy: true, error: undefined });
    rerender({ busy: false, error: "Stale" });

    const onDeclinedAfterUnmount = vi.fn();
    act(() => {
      expect(
        result.current.run(() => p2.promise, {
          onDeclined: onDeclinedAfterUnmount,
        }),
      ).toBe(true);
    });

    // Stale p1 rejects -> must NOT release p2's lock.
    await act(async () => {
      p1.reject(new Error("late p1 error"));
      await Promise.resolve();
    });
    expect(result.current.admitted).toBe(true);
    expect(result.current.submitted.current).toBe(true);

    // Unmount while p2 is pending, then resolve p2 as declined -> onDeclined must NOT fire.
    unmount();
    await act(async () => {
      (p2.resolve as (v: unknown) => void)({ admitted: false });
      await Promise.resolve();
    });
    expect(onDeclinedAfterUnmount).not.toHaveBeenCalled();
  });
});

describe("2. useSignupSubmission races: receipt-check 4xx preserves dispatched intent & same-turn double submit", () => {
  const publicSubmission: CapturedSignupSubmission = {
    mode: "public",
    clientKey: "11111111-1111-4111-8111-111111111111",
    answers: {
      englishName: "Alice",
      firstName: "Alice",
      lastName: "Chen",
      email: "alice@example.test",
      firstChoiceId: "math",
      policyRevision: "r1",
      slotIds: ["s1"],
    } as unknown as Extract<CapturedSignupSubmission, { mode: "public" }>["answers"],
  };

  const signedInSubmission: CapturedSignupSubmission = {
    mode: "signedIn",
    email: "alice@example.test",
    clientKey: "22222222-2222-4222-8222-222222222222",
    answers: {
      firstChoiceId: "math",
      policyRevision: "r1",
      slotIds: ["s1"],
    } as unknown as Extract<
      CapturedSignupSubmission,
      { mode: "signedIn" }
    >["answers"],
  };

  it("keeps an already-dispatched public intent frozen when retry receipt recovery fails with 429/401/403", async () => {
    const { result } = renderHook(() =>
      useSignupSubmission({
        email: "alice@example.test",
        canSubmitNow: true,
        skipInitialCaptchaFetch: true,
      }),
    );

    // Initial submit fails ambiguously (500 / dropped network).
    trpcMocks.submitSurvey.mockRejectedValueOnce(new Error("Network lost"));
    await act(async () => {
      await result.current.sendSubmission(publicSubmission);
    });
    expect(result.current.holdDraft).toBe(true);
    expect(result.current.acknowledgement).toBeNull();

    // Retry calls recoverReceipt, which fails with 429 TOO_MANY_REQUESTS!
    // This MUST NOT clear the held draft or abandon the original clientKey.
    trpcMocks.signupReceipt.mockRejectedValueOnce(
      Object.assign(new Error("Rate limited"), {
        data: { code: "TOO_MANY_REQUESTS", httpStatus: 429 },
      }),
    );
    await act(async () => {
      await result.current.sendSubmission();
    });
    expect(result.current.holdDraft).toBe(true);
    expect(trpcMocks.submitSurvey).toHaveBeenCalledTimes(1);

    // Subsequent retry still carries the EXACT original clientKey and recovers the saved receipt.
    trpcMocks.signupReceipt.mockResolvedValueOnce({
      emailSent: true,
      intentId: "recovered-public-1",
    });
    await act(async () => {
      await result.current.sendSubmission();
    });
    expect(trpcMocks.signupReceipt).toHaveBeenLastCalledWith({
      clientKey: publicSubmission.clientKey,
      answers: publicSubmission.answers,
    });
    expect(result.current.acknowledgement).toEqual({
      emailSent: true,
      intentId: "recovered-public-1",
      email: "alice@example.test",
    });
    expect(trpcMocks.submitSurvey).toHaveBeenCalledTimes(1);
  });

  it("keeps a dispatched signed-in intent frozen when retry receipt check returns 401 UNAUTHORIZED, yet releases on submit 4xx", async () => {
    const { result } = renderHook(() =>
      useSignupSubmission({
        email: "alice@example.test",
        canSubmitNow: true,
        skipInitialCaptchaFetch: true,
      }),
    );

    // Same-turn double submission starts only one in-flight request.
    const deferred = createDeferred<{ intentId: string }>();
    trpcMocks.submitSignedIn.mockReturnValueOnce(deferred.promise);
    let pA!: Promise<void>;
    let pB!: Promise<void>;
    act(() => {
      pA = result.current.sendSubmission(signedInSubmission);
      pB = result.current.sendSubmission(signedInSubmission);
    });
    expect(trpcMocks.submitSignedIn).toHaveBeenCalledTimes(1);

    await act(async () => {
      deferred.reject(new Error("504 Gateway Timeout"));
      await Promise.all([pA, pB]);
    });
    expect(result.current.holdDraft).toBe(true);

    // Retry receipt check fails with 401 -> MUST keep intent held!
    trpcMocks.signedInReceipt.mockRejectedValueOnce(
      Object.assign(new Error("Session expired"), {
        data: { code: "UNAUTHORIZED", httpStatus: 401 },
      }),
    );
    await act(async () => {
      await result.current.sendSubmission();
    });
    expect(result.current.holdDraft).toBe(true);

    // When receipt check confirms null (not committed) and submit itself rejects with 409 CONFLICT,
    // the held draft releases cleanly so the applicant can edit and resubmit.
    trpcMocks.signedInReceipt.mockResolvedValueOnce(null);
    trpcMocks.submitSignedIn.mockRejectedValueOnce(
      Object.assign(new Error("Policy changed"), {
        data: { code: "CONFLICT", httpStatus: 409 },
      }),
    );
    await act(async () => {
      await result.current.sendSubmission();
    });
    expect(result.current.holdDraft).toBe(false);
  });
});

describe("3. useI18nBundle races: exhausted-loader revival, inline retryDelaysMs stability & prototype keys", () => {
  function bundleScripts(bundleId?: string): HTMLScriptElement[] {
    const selector = bundleId
      ? `script[data-i18n-bundle-id="${bundleId}"]`
      : "script[data-i18n-bundle-id]";
    return Array.from(document.head.querySelectorAll<HTMLScriptElement>(selector));
  }

  it("restarts an exhausted idle loader when a second subscriber mounts, notifying both subscribers once loaded", () => {
    vi.useFakeTimers();
    const bundleId = "race-test:exhausted-revival";
    const scriptUrl = "/api/i18n/bundle/zh/public/revival";

    function Consumer({ label }: { label: string }) {
      const state = useI18nBundle(bundleId, scriptUrl, [100]);
      return (
        <output data-testid={label} data-current={String(state.isCurrent)}>
          {state.messages ? JSON.stringify(state.messages) : "empty"}
        </output>
      );
    }

    const first = render(<Consumer label="first" />);
    expect(bundleScripts(bundleId)).toHaveLength(1);

    // Exhaust initial attempt + 1 retry.
    act(() => {
      bundleScripts(bundleId)[0]!.onerror?.(new Event("error"));
    });
    act(() => {
      vi.advanceTimersByTime(100);
    });
    expect(bundleScripts(bundleId)).toHaveLength(1);
    act(() => {
      bundleScripts(bundleId)[0]!.onerror?.(new Event("error"));
    });
    expect(bundleScripts(bundleId)).toHaveLength(0);

    // Second subscriber mounts while first is still mounted on the exhausted loader ->
    // MUST immediately kick off a fresh load attempt instead of deadlocking.
    const second = render(<Consumer label="second" />);
    expect(bundleScripts(bundleId)).toHaveLength(1);

    const script = bundleScripts(bundleId)[0]!;
    act(() => {
      getI18nBundleRegistry()[bundleId] = { common: { ok: "Recovered" } };
      script.onload?.(new Event("load"));
    });

    expect(screen.getByTestId("first").textContent).toBe(
      JSON.stringify({ common: { ok: "Recovered" } }),
    );
    expect(screen.getByTestId("second").textContent).toBe(
      JSON.stringify({ common: { ok: "Recovered" } }),
    );
    expect(screen.getByTestId("first").getAttribute("data-current")).toBe("true");
    expect(screen.getByTestId("second").getAttribute("data-current")).toBe("true");
    first.unmount();
    second.unmount();
  });

  it("does not abort and restart an in-flight script when parent re-renders with a fresh inline retryDelaysMs array", () => {
    const bundleId = "race-test:inline-retry-array";
    const scriptUrl = "/api/i18n/bundle/zh/public/stable";

    function Parent({ tick }: { tick: number }) {
      // Fresh array identity every render!
      const state = useI18nBundle(bundleId, scriptUrl, [250, 750]);
      return <output data-testid="tick">{`${tick}:${state.isCurrent}`}</output>;
    }

    const view = render(<Parent tick={1} />);
    const initialScript = bundleScripts(bundleId)[0]!;
    expect(initialScript).toBeDefined();

    view.rerender(<Parent tick={2} />);
    view.rerender(<Parent tick={3} />);

    // Exact same <script> DOM node remains in flight (never torn down or restarted).
    const currentScripts = bundleScripts(bundleId);
    expect(currentScripts).toHaveLength(1);
    expect(currentScripts[0]).toBe(initialScript);
  });

  it("never adopts Object.prototype properties for prototype-key bundleIds and cleans up scripts on rapid switch", () => {
    const view = renderHook(
      ({ bundleId, url }: { bundleId: string; url: string }) =>
        useI18nBundle(bundleId, url, []),
      {
        initialProps: {
          bundleId: "race-test:bundle-a",
          url: "/api/i18n/bundle/zh/public/a",
        },
      },
    );
    const scriptA = bundleScripts("race-test:bundle-a")[0]!;
    expect(scriptA).toBeDefined();

    // Switch rapidly to bundle-b before bundle-a finishes.
    view.rerender({
      bundleId: "race-test:bundle-b",
      url: "/api/i18n/bundle/en/public/b",
    });
    expect(bundleScripts("race-test:bundle-a")).toHaveLength(0);
    expect(scriptA.onload).toBeNull();
    expect(bundleScripts("race-test:bundle-b")).toHaveLength(1);

    // Prototype key `toString` must NOT treat Object.prototype.toString as loaded messages.
    const protoHook = renderHook(() =>
      useI18nBundle("toString", undefined, []),
    );
    expect(typeof protoHook.result.current.messages).not.toBe("function");
    view.unmount();
    protoHook.unmount();
  });
});

describe("4. useUserSuspension races: double-click prompt, unmount during prompt, and stale error closure", () => {
  const wrapper = ({ children }: { children: React.ReactNode }) => (
    <NextIntlClientProvider locale="en" messages={en} timeZone="UTC">
      {children}
    </NextIntlClientProvider>
  );

  it("prevents concurrent double-open of promptText and never mutates after unmount", async () => {
    const promptGate = createDeferred<string | null>();
    const promptText = vi.fn(() => promptGate.promise);
    const openReview = vi.fn();

    const { result, unmount } = renderHook(
      () =>
        useUserSuspension({
          actionReview: {
            open: openReview,
            alertActive: false,
          } as unknown as Parameters<typeof useUserSuspension>[0]["actionReview"],
          promptText,
          isAdminTier: true,
        }),
      { wrapper },
    );

    // Rapid same-turn double click -> only ONE promptText dialog is opened.
    let p1!: Promise<void>;
    let p2!: Promise<void>;
    act(() => {
      p1 = result.current.requestSuspend("user-1", 4);
      p2 = result.current.requestSuspend("user-1", 4);
    });
    expect(promptText).toHaveBeenCalledTimes(1);

    // Unmount while prompt is open, then resolve with a valid reason -> MUST NOT invoke suspendMutate.
    unmount();
    await act(async () => {
      promptGate.resolve("Policy violation");
      await Promise.all([p1, p2]);
    });
    expect(trpcMocks.suspendMutate).not.toHaveBeenCalled();
  });

  it("reads the latest mutation errors (no stale closure) when recoverUsersRefresh finishes", async () => {
    const refreshGate = createDeferred<void>();
    trpcMocks.invalidateAccounts.mockReturnValueOnce(refreshGate.promise);

    const { result, rerender } = renderHook(
      () =>
        useUserSuspension({
          actionReview: {
            open: vi.fn(),
            alertActive: false,
          } as unknown as Parameters<typeof useUserSuspension>[0]["actionReview"],
          promptText: vi.fn(),
          isAdminTier: true,
        }),
      { wrapper },
    );

    // Start recovery BEFORE suspendError transitions to CONFLICT.
    let recovery!: Promise<void>;
    act(() => {
      recovery = result.current.recoverUsersRefresh();
    });
    expect(result.current.suspendRefreshing).toBe(true);

    // While refresh is in flight, suspendUser.error becomes CONFLICT and hook re-renders.
    trpcMocks.suspendError = { data: { code: "CONFLICT" } };
    rerender();

    await act(async () => {
      refreshGate.resolve();
      await recovery;
    });

    // recoverUsersRefresh MUST see the fresh CONFLICT error and reset it.
    expect(trpcMocks.suspendReset).toHaveBeenCalledTimes(1);
    expect(result.current.suspendRefreshing).toBe(false);
    expect(result.current.suspendRefreshFailed).toBe(false);
  });
});

describe("5. useNotificationRecordReveal races: highlight survives ready flicker & equal-value arrival clone", () => {
  it("preserves the 2.8s reveal highlight across transient ready=false refetches and equal-value arrival clones", () => {
    vi.useFakeTimers();
    const scrollIntoView = vi.fn();
    window.history.replaceState(null, "", "/admin/pairings#pair-42");
    vi.spyOn(Element.prototype, "getClientRects").mockReturnValue({
      length: 1,
    } as DOMRectList);
    Object.defineProperty(Element.prototype, "scrollIntoView", {
      configurable: true,
      value: scrollIntoView,
    });

    const onCancel = vi.fn();
    function Harness({
      arrival,
      ready,
    }: {
      arrival: { pathname: string; hash: string; sequence: number } | null;
      ready: boolean;
    }) {
      useNotificationRecordReveal(arrival, ready, onCancel);
      return (
        <main id="admin-content">
          <article id="pair-42">Pairing row</article>
        </main>
      );
    }

    const view = render(
      <Harness
        arrival={{ pathname: "/admin/pairings", hash: "#pair-42", sequence: 1 }}
        ready
      />,
    );
    const target = screen.getByText("Pairing row");
    expect(document.activeElement).toBe(target);
    expect(target.getAttribute("data-notification-revealed")).toBe("true");
    expect(target.classList.contains("ring-2")).toBe(true);

    // Background refetch sets ready=false and clones arrival with identical identity fields.
    view.rerender(
      <Harness
        arrival={{ pathname: "/admin/pairings", hash: "#pair-42", sequence: 1 }}
        ready={false}
      />,
    );
    expect(target.getAttribute("data-notification-revealed")).toBe("true");
    expect(target.classList.contains("ring-2")).toBe(true);

    // Advancing past the 2800ms highlight timer clears it naturally.
    act(() => {
      vi.advanceTimersByTime(2_800);
    });
    expect(target.getAttribute("data-notification-revealed")).toBeNull();
    expect(target.classList.contains("ring-2")).toBe(false);
    expect(onCancel).not.toHaveBeenCalled();
  });
});

describe("6. useIdlePollInterval & useVisibilityAwareInterval: backward clock jump, sub-second idle threshold & stale callback", () => {
  it("wakes from sub-second idle thresholds and survives backward Date.now() jumps without freezing resume callbacks", async () => {
    vi.useFakeTimers();
    vi.setSystemTime(new Date("2026-11-15T12:00:00.000Z"));
    vi.resetModules();

    const { useIdlePollInterval, useVisibilityAwareInterval } = await import(
      "./use-idle-poll"
    );

    const onResume = vi.fn();
    const ticks: number[] = [];

    function Probe({ version }: { version: number }) {
      const interval = useIdlePollInterval({
        enabled: true,
        activeIntervalMs: 30_000,
        idleAfterMs: 500,
        onResume,
      });
      useVisibilityAwareInterval(() => {
        ticks.push(version);
      }, 1_000);
      return <output data-testid="interval">{String(interval)}</output>;
    }

    const view = render(<Probe version={1} />);
    expect(screen.getByTestId("interval").textContent).toBe("30000");

    // Go idle after 500ms (< 1000ms interaction throttle).
    act(() => {
      vi.advanceTimersByTime(500);
    });
    expect(screen.getByTestId("interval").textContent).toBe("false");

    // Pointer interaction at t = 650ms (< 1000ms) MUST wake immediately!
    act(() => {
      vi.advanceTimersByTime(150);
      fireEvent.pointerDown(window);
    });
    expect(screen.getByTestId("interval").textContent).toBe("30000");
    expect(onResume).toHaveBeenCalledTimes(1);

    // Update callback closure to version=2 and verify interval uses fresh closure (no stale closure).
    view.rerender(<Probe version={2} />);
    act(() => {
      vi.advanceTimersByTime(1_000);
    });
    expect(ticks.at(-1)).toBe(2);

    // Simulate NTP backward clock jump (-60 seconds) while idle -> subsequent interaction still fires onResume!
    act(() => {
      vi.advanceTimersByTime(500);
    });
    expect(screen.getByTestId("interval").textContent).toBe("false");
    act(() => {
      vi.setSystemTime(new Date(Date.now() - 60_000));
      fireEvent.keyDown(window, { key: "Tab" });
    });
    expect(screen.getByTestId("interval").textContent).toBe("30000");
    expect(onResume).toHaveBeenCalledTimes(2);

    view.unmount();
    expect(vi.getTimerCount()).toBe(0);
  });
});

describe("7. Clocks, focus stability, scroll thumb, Pager, table sorting, schedule poll & draft hooks", () => {
  it("useConfirmationClock caps huge expiries below 32-bit overflow and cleans up timers on unmount", () => {
    vi.useFakeTimers({
      toFake: ["setTimeout", "clearTimeout", "performance", "Date"],
    });
    const setTimeoutSpy = vi.spyOn(globalThis, "setTimeout");
    const receivedAt = performance.now();
    const serverNow = new Date("2026-10-01T12:00:00Z");
    // 40-day expiry exceeds 2^31-1 ms (~24.8 days).
    const anchor: AnchoredConfirmation = {
      ticket: {
        id: "long-ticket",
        serverNow,
        readyAt: serverNow,
        expiresAt: new Date(serverNow.getTime() + 40 * 24 * 60 * 60 * 1_000),
      },
      requestStartedAt: receivedAt,
      receivedAt,
    };

    const { result, unmount } = renderHook(() => useConfirmationClock(anchor));
    expect(result.current.eligible).toBe(true);
    const scheduledDelay = setTimeoutSpy.mock.calls.at(-1)![1]!;
    expect(scheduledDelay).toBe(MAX_SCHEDULED_WAKEUP_DELAY_MS);
    expect(scheduledDelay).toBeLessThan(2_147_483_647);

    unmount();
    expect(vi.getTimerCount()).toBe(0);
  });

  it("useServerBoundaryClockState cleans up timers on unmount and resets cleanly across rapid anchor swaps", () => {
    vi.useFakeTimers();
    let monotonic = 100;
    vi.spyOn(performance, "now").mockImplementation(() => monotonic);
    const a1 = Date.parse("2026-10-30T08:00:00Z");
    const a2 = Date.parse("2026-10-30T09:00:00Z");

    const { result, rerender, unmount } = renderHook(
      ({ anchor, b }: { anchor: number | undefined; b: readonly number[] }) =>
        useServerBoundaryClockState(anchor, b),
      { initialProps: { anchor: a1, b: [a1 + 5_000] } },
    );
    expect(result.current.nowMs).toBe(a1);
    monotonic = 2_100;
    expect(result.current.readNowMs()).toBe(a1 + 2_000);

    rerender({ anchor: a2, b: [a2 + 3_000] });
    expect(result.current.nowMs).toBe(a2);
    expect(result.current.readNowMs()).toBe(a2);

    unmount();
    expect(vi.getTimerCount()).toBe(0);
  });

  it("useProfileReloadFocus returns stable callbacks and clears stale outcome when a new reload begins", () => {
    const apis: Array<{
      beginReload: () => void;
      finishReload: (ok: boolean) => void;
    }> = [];
    function Harness({ reloading }: { reloading: boolean }) {
      const formRef = useRef<HTMLFormElement>(null);
      const api = useProfileReloadFocus(formRef, reloading);
      useLayoutEffect(() => {
        apis.push(api);
      });
      return (
        <div>
          <button type="button">Trigger</button>
          <form ref={formRef}>
            <input aria-label="Name" />
          </form>
        </div>
      );
    }

    const view = render(<Harness reloading={false} />);
    const trigger = screen.getByRole("button", { name: "Trigger" });
    const input = screen.getByLabelText("Name");
    trigger.focus();

    // Start reload #1, finish while reloading=true, then abort & begin reload #2 before commit.
    apis.at(-1)!.beginReload();
    view.rerender(<Harness reloading />);
    apis.at(-1)!.finishReload(true);
    // Callback identity stays strictly stable across rerenders.
    expect(apis[0]).toBe(apis[1]);
    expect(apis[0]!.beginReload).toBe(apis[1]!.beginReload);

    // Starting reload #2 clears reload #1's pending outcome so it cannot steal focus early.
    apis.at(-1)!.beginReload();
    view.rerender(<Harness reloading={false} />);
    expect(document.activeElement).toBe(trigger);
    expect(document.activeElement).not.toBe(input);
  });

  it("useCustomScrollThumb keeps observers attached and invokes latest inline onMetrics without re-subscribing", () => {
    let observerCreations = 0;
    let observerDisconnects = 0;
    let resizeCallback: (() => void) | null = null;
    vi.stubGlobal(
      "ResizeObserver",
      class {
        constructor(cb: () => void) {
          observerCreations += 1;
          resizeCallback = cb;
        }
        observe = vi.fn();
        unobserve = vi.fn();
        disconnect = () => {
          observerDisconnects += 1;
        };
      },
    );
    vi.stubGlobal("requestAnimationFrame", (cb: FrameRequestCallback) => {
      cb(0);
      return 1;
    });
    vi.stubGlobal("cancelAnimationFrame", vi.fn());

    const seen: string[] = [];
    function ScrollProbe({ tag }: { tag: string }) {
      const { scrollRef } = useCustomScrollThumb({
        // Fresh inline lambda every render!
        onMetrics: (m) => seen.push(`${tag}:${m.scrollTop}`),
      });
      return <div ref={scrollRef} data-testid="viewport" />;
    }

    const view = render(<ScrollProbe tag="v1" />);
    expect(observerCreations).toBe(1);
    expect(observerDisconnects).toBe(0);
    expect(seen.length).toBeGreaterThan(0);
    expect(seen.every((entry) => entry === "v1:0")).toBe(true);

    seen.length = 0;
    view.rerender(<ScrollProbe tag="v2" />);
    // Must NOT tear down & recreate ResizeObserver just because inline onMetrics identity changed.
    expect(observerCreations).toBe(1);
    expect(observerDisconnects).toBe(0);

    // Firing the existing ResizeObserver invokes the LATEST `v2` inline callback (no stale closure).
    act(() => {
      resizeCallback?.();
    });
    expect(seen).toEqual(["v2:0"]);

    view.unmount();
    expect(observerDisconnects).toBe(1);
  });

  it("Pager clamps negative and non-finite page props cleanly without emitting negative pages", () => {
    const setPage = vi.fn();
    const wrap = (page: number, more = true) => (
      <NextIntlClientProvider locale="en" messages={en} timeZone="UTC">
        <Pager page={page} setPage={setPage} more={more} />
      </NextIntlClientProvider>
    );

    const view = render(wrap(-5));
    const prevBtn = screen.getByRole<HTMLButtonElement>("button", {
      name: en.workflows.previous,
    });
    const nextBtn = screen.getByRole<HTMLButtonElement>("button", {
      name: en.workflows.next,
    });
    expect(prevBtn.disabled).toBe(true);
    expect(screen.getByRole("status").textContent).toBe("Page 1");
    fireEvent.click(nextBtn);
    expect(setPage).toHaveBeenCalledWith(1);

    view.rerender(wrap(Number.NaN));
    expect(prevBtn.disabled).toBe(true);
    expect(screen.getByRole("status").textContent).toBe("Page 1");
  });

  it("sortTableChildren ignores sr-only & table-actions-heading tokens separated by newlines or tabs", () => {
    render(
      <NextIntlClientProvider locale="en" messages={en} timeZone="UTC">
        <SummaryTable label="Whitespace classes" sortable>
          <thead>
            <tr>
              <th>Label</th>
              <th className={"px-2\n\ttable-actions-heading\t"}>Actions</th>
            </tr>
          </thead>
          <tbody>
            <tr key="b" data-testid="b">
              <td>
                <span className={"\n\tsr-only\n"}>AAA hidden</span>
                Zebra
              </td>
              <td>Edit</td>
            </tr>
            <tr key="a" data-testid="a">
              <td>
                <span className={"  sr-only  "}>ZZZ hidden</span>
                Apple
              </td>
              <td>Edit</td>
            </tr>
          </tbody>
        </SummaryTable>
      </NextIntlClientProvider>,
    );

    // Actions column with multiline/tab whitespace must remain unsortable.
    expect(screen.queryByRole("button", { name: "Actions" })).toBeNull();

    // Sorting Label must ignore `\n\tsr-only\n` text so Apple precedes Zebra.
    fireEvent.click(screen.getByRole("button", { name: "Label" }));
    expect(
      screen
        .getAllByTestId(/^(a|b)$/)
        .map((row) => row.getAttribute("data-testid")),
    ).toEqual(["a", "b"]);
  });

  it("useSchedulePollSync omits r=1 for tutees even when includeRecurringSchedule=true and survives backward clock jumps", async () => {
    vi.useFakeTimers();
    vi.setSystemTime(new Date("2026-11-15T12:00:00.000Z"));
    const fetchMock = vi.fn(async (_url: string) => ({
      ok: true,
      status: 200,
      headers: { get: () => '"etag-1"' },
      json: async () => ({ a: "a1", c: "c1" }),
    }));
    vi.stubGlobal("fetch", fetchMock);
    vi.stubGlobal("EventSource", undefined);

    function PollHarness() {
      useSchedulePollSync({
        role: "tutee",
        includeRecurringSchedule: true,
      });
      return null;
    }

    const view = render(<PollHarness />);
    await act(async () => {
      await Promise.resolve();
      await Promise.resolve();
    });
    expect(fetchMock).toHaveBeenCalledTimes(1);
    expect(fetchMock.mock.calls[0]?.[0]).toBe(
      "/api/schedule-fingerprint?role=tutee",
    );

    // Jump wall clock backward by 2 minutes; returning focus must STILL poll instead of suppressing forever.
    act(() => {
      vi.setSystemTime(new Date(Date.now() - 120_000));
      window.dispatchEvent(new Event("focus"));
    });
    await act(async () => {
      await Promise.resolve();
      await Promise.resolve();
    });
    expect(fetchMock).toHaveBeenCalledTimes(2);
    view.unmount();
  });

  it("usePrefilledField, useVersionedDraft & useHistoryReadDenial uphold draft ownership and denial latching", () => {
    // 1. usePrefilledField adopts async prefill once, never overwrites after edit (even cleared to "").
    const prefill = renderHook(
      ({ incoming }: { incoming: string | undefined }) =>
        usePrefilledField("", incoming),
      { initialProps: { incoming: undefined as string | undefined } },
    );
    expect(prefill.result.current[0]).toBe("");
    prefill.rerender({ incoming: "Prefilled" });
    expect(prefill.result.current[0]).toBe("Prefilled");
    act(() => {
      prefill.result.current[1]("");
    });
    expect(prefill.result.current[0]).toBe("");
    prefill.rerender({ incoming: "Late Refetch" });
    expect(prefill.result.current[0]).toBe("");

    // 2. useVersionedDraft adopts newer baseline while clean, protects dirty edits, and supports adoptSnapshot.
    const adoptedSpy = vi.fn();
    function DraftProbe({
      v,
      val,
    }: {
      v: number;
      val: string;
    }) {
      const [canAdopt] = useState(true);
      const draft = useVersionedDraft({
        incomingVersion: v,
        incomingValue: val,
        canAdopt,
        isDraftClean: (d, b) => d === b,
        onAdopted: adoptedSpy,
      });
      return (
        <div>
          <output data-testid="draft">{`${draft.version}:${draft.value}`}</output>
          <button type="button" onClick={() => draft.setDraft("local-edit")}>
            Edit
          </button>
          <button
            type="button"
            onClick={() => draft.adoptSnapshot(10, "server-v10")}
          >
            Adopt
          </button>
        </div>
      );
    }
    const draftView = render(<DraftProbe v={1} val="v1" />);
    expect(screen.getByTestId("draft").textContent).toBe("1:v1");
    draftView.rerender(<DraftProbe v={2} val="v2" />);
    expect(screen.getByTestId("draft").textContent).toBe("2:v2");
    expect(adoptedSpy).toHaveBeenCalled();

    fireEvent.click(screen.getByRole("button", { name: "Edit" }));
    expect(screen.getByTestId("draft").textContent).toBe("2:local-edit");
    draftView.rerender(<DraftProbe v={3} val="v3" />);
    // Dirty draft blocks silent overwrite.
    expect(screen.getByTestId("draft").textContent).toBe("2:local-edit");
    fireEvent.click(screen.getByRole("button", { name: "Adopt" }));
    expect(screen.getByTestId("draft").textContent).toBe("10:server-v10");

    // 3. useHistoryReadDenial stays latched across fetches and clears only on clean success.
    const initialDenialProps: {
      error: unknown;
      isSuccess: boolean;
      isFetching: boolean;
    } = {
      error: { data: { code: "FORBIDDEN" } },
      isSuccess: false,
      isFetching: false,
    };
    const denial = renderHook(
      (q: { error: unknown; isSuccess: boolean; isFetching: boolean }) =>
        useHistoryReadDenial(q),
      { initialProps: initialDenialProps },
    );
    expect(denial.result.current).toBe(true);
    denial.rerender({ error: null, isSuccess: true, isFetching: true });
    expect(denial.result.current).toBe(true);
    denial.rerender({ error: null, isSuccess: true, isFetching: false });
    expect(denial.result.current).toBe(false);
  });
});

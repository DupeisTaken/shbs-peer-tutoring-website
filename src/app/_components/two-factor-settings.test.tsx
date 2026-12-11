// @vitest-environment jsdom
import { afterEach, beforeEach, expect, it, vi } from "vitest";
import {
  act,
  cleanup,
  fireEvent,
  render,
  screen,
  waitFor,
} from "@testing-library/react";
import { QueryClientProvider } from "@tanstack/react-query";
import { NextIntlClientProvider } from "next-intl";
import { createQueryClient } from "~/trpc/query-client";
import { localizeAccountError } from "~/lib/account-error-message";
import en from "../../../messages/en.json";
import zh from "../../../messages/zh.json";

type QueryError = { message: string; data?: { code?: string } } | null;

const mocks = vi.hoisted(() => {
  const state: {
    mutate: ReturnType<typeof vi.fn<(input: unknown) => void>>;
    reset: ReturnType<typeof vi.fn<() => void>>;
    meRefetch: ReturnType<
      typeof vi.fn<
        () => Promise<{
          isSuccess: boolean;
          data: { twoFactorEnabled: boolean } | undefined;
        }>
      >
    >;
    featuresRefetch: ReturnType<
      typeof vi.fn<
        () => Promise<{
          isSuccess: boolean;
          data:
            | { EMAIL_2FA: boolean; EMAIL_DELIVERY_AVAILABLE: boolean }
            | undefined;
        }>
      >
    >;
    meData: { twoFactorEnabled: boolean } | undefined;
    featuresData:
      { EMAIL_2FA: boolean; EMAIL_DELIVERY_AVAILABLE: boolean } | undefined;
    meError: QueryError;
    featuresError: QueryError;
    meFetching: boolean;
    featuresFetching: boolean;
    pending: boolean;
    recover: boolean;
    realQueries: boolean;
    meOptions: ReturnType<typeof vi.fn<(options?: unknown) => void>>;
    featuresOptions: ReturnType<typeof vi.fn<(options?: unknown) => void>>;
    meFetches: ReturnType<typeof vi.fn<() => void>>;
    featuresFetches: ReturnType<typeof vi.fn<() => void>>;
    customMeRefetch: null | (() => unknown);
    customFeaturesRefetch: null | (() => unknown);
    error: QueryError;
    onSuccess: null | (() => Promise<void>);
    onSettled: null | (() => void);
  } = {
    mutate: vi.fn(),
    reset: vi.fn(),
    meRefetch: vi.fn(),
    featuresRefetch: vi.fn(),
    meData: { twoFactorEnabled: true },
    featuresData: { EMAIL_2FA: true, EMAIL_DELIVERY_AVAILABLE: true },
    meError: null,
    featuresError: null,
    meFetching: false,
    featuresFetching: false,
    pending: false,
    recover: false,
    realQueries: false,
    meOptions: vi.fn(),
    featuresOptions: vi.fn(),
    meFetches: vi.fn(),
    featuresFetches: vi.fn(),
    customMeRefetch: null,
    customFeaturesRefetch: null,
    error: null,
    onSuccess: null,
    onSettled: null,
  };
  return state;
});

vi.mock("~/trpc/react", async () => {
  const { useQuery } = await import("@tanstack/react-query");
  return {
    api: {
      program: {
        features: {
          useQuery: (_input?: unknown, options?: { enabled?: boolean }) => {
            mocks.featuresOptions(options);
            const live = useQuery({
              queryKey: [["program", "features"], { type: "query" }],
              queryFn: async () => {
                mocks.featuresFetches();
                if (mocks.featuresError)
                  throw Object.assign(
                    new Error(mocks.featuresError.message),
                    mocks.featuresError,
                  );
                return mocks.featuresData;
              },
              enabled: mocks.realQueries && options?.enabled !== false,
            });
            if (mocks.realQueries) {
              return {
                ...live,
                refetch: (...args: Parameters<typeof live.refetch>) =>
                  mocks.customFeaturesRefetch
                    ? mocks.customFeaturesRefetch()
                    : live.refetch(...args),
              };
            }
            return {
              data: mocks.featuresData,
              error: mocks.featuresError,
              isFetching: mocks.featuresFetching,
              isSuccess: Boolean(mocks.featuresData) && !mocks.featuresError,
              refetch: mocks.featuresRefetch,
            };
          },
        },
      },
      account: {
        me: {
          useQuery: (_input?: unknown, options?: { enabled?: boolean }) => {
            mocks.meOptions(options);
            const live = useQuery({
              queryKey: [["account", "me"], { type: "query" }],
              queryFn: async () => {
                mocks.meFetches();
                if (mocks.meError)
                  throw Object.assign(
                    new Error(mocks.meError.message),
                    mocks.meError,
                  );
                return mocks.meData;
              },
              enabled: mocks.realQueries && options?.enabled !== false,
            });
            if (mocks.realQueries) {
              return {
                ...live,
                refetch: (...args: Parameters<typeof live.refetch>) =>
                  mocks.customMeRefetch
                    ? mocks.customMeRefetch()
                    : live.refetch(...args),
              };
            }
            return {
              data: mocks.meData,
              error: mocks.meError,
              isFetching: mocks.meFetching,
              isSuccess: Boolean(mocks.meData) && !mocks.meError,
              refetch: mocks.meRefetch,
            };
          },
        },
        setTwoFactorEnabled: {
          useMutation: (options: {
            onSuccess?: () => Promise<void>;
            onSettled?: () => void;
          }) => {
            mocks.onSuccess = options.onSuccess ?? null;
            mocks.onSettled = options.onSettled ?? null;
            return {
              mutate: (input: unknown) => {
                mocks.mutate(input);
                if (mocks.recover) {
                  void options
                    .onSuccess?.()
                    .finally(() => options.onSettled?.());
                }
              },
              reset: mocks.reset,
              isPending: mocks.pending,
              error: mocks.error,
            };
          },
        },
      },
    },
  };
});

import { TwoFactorSettings } from "./two-factor-settings";

let queryClient: ReturnType<typeof createQueryClient>;
const wrap = (
  locale: "en" | "zh" = "en",
  suppressReadAlert = false,
  suppressAllAlerts = false,
) => (
  <QueryClientProvider client={queryClient}>
    <NextIntlClientProvider
      locale={locale}
      messages={locale === "zh" ? zh : en}
    >
      <TwoFactorSettings
        suppressReadAlert={suppressReadAlert}
        suppressAllAlerts={suppressAllAlerts}
      />
    </NextIntlClientProvider>
  </QueryClientProvider>
);

beforeEach(() => {
  vi.clearAllMocks();
  queryClient = createQueryClient();
  queryClient.setDefaultOptions({ queries: { retry: false } });
  Object.assign(mocks, {
    meData: { twoFactorEnabled: true },
    featuresData: { EMAIL_2FA: true, EMAIL_DELIVERY_AVAILABLE: true },
    meError: null,
    featuresError: null,
    meFetching: false,
    featuresFetching: false,
    pending: false,
    recover: false,
    realQueries: false,
    customMeRefetch: null,
    customFeaturesRefetch: null,
    error: null,
  });
  mocks.meRefetch.mockImplementation(async () => ({
    isSuccess: Boolean(mocks.meData) && !mocks.meError,
    data: mocks.meData,
  }));
  mocks.featuresRefetch.mockImplementation(async () => ({
    isSuccess: Boolean(mocks.featuresData) && !mocks.featuresError,
    data: mocks.featuresData,
  }));
});
afterEach(() => {
  cleanup();
  queryClient.clear();
});

it.each([
  { locale: "en" as const, messages: en },
  { locale: "zh" as const, messages: zh },
])(
  "shows exhaustion, preserves the draft during pending/error states and clears it only after recovery ($locale)",
  async ({ locale, messages }) => {
    const labels = messages.auth.twoFactor.settings;
    const view = render(wrap(locale));
    const input = screen.getByLabelText<HTMLInputElement>(
      labels.currentPassword,
    );
    fireEvent.change(input, { target: { value: "SyntheticPassword239!" } });
    input.focus();
    fireEvent.submit(input.closest("form")!);
    expect(mocks.mutate).toHaveBeenCalledWith({
      enabled: false,
      currentPassword: "SyntheticPassword239!",
    });

    mocks.pending = true;
    view.rerender(wrap(locale));
    expect(
      screen.getByRole<HTMLButtonElement>("button", { name: labels.saving })
        .disabled,
    ).toBe(true);
    expect(input.value).toBe("SyntheticPassword239!");

    mocks.pending = false;
    mocks.error = {
      message:
        "Too many password confirmations. Wait fifteen minutes before trying again.",
    };
    mocks.onSettled?.();
    view.rerender(wrap(locale));
    expect(
      screen.getByText(localizeAccountError(mocks.error.message, locale)),
    ).toBeTruthy();
    expect(input.value).toBe("SyntheticPassword239!");
    expect(mocks.meRefetch).not.toHaveBeenCalled();

    mocks.error = null;
    mocks.recover = true;
    mocks.meData = { twoFactorEnabled: false };
    fireEvent.submit(input.closest("form")!);
    await waitFor(() => expect(input.value).toBe(""));
    expect(mocks.meRefetch).toHaveBeenCalledOnce();
    expect(mocks.featuresRefetch).toHaveBeenCalledOnce();
    view.rerender(wrap(locale));
    expect(screen.getByText(labels.saved)).toBeTruthy();
    const enableButton = screen.getByRole<HTMLButtonElement>("button", {
      name: labels.enable,
    });
    expect(enableButton.disabled).toBe(false);
    fireEvent.click(enableButton);
    expect(input.getAttribute("aria-invalid")).toBe("true");
  },
);

it.each([
  { locale: "en" as const, messages: en },
  { locale: "zh" as const, messages: zh },
])(
  "does not misreport loading or failed reads as Disabled or program-off ($locale)",
  ({ locale, messages }) => {
    const labels = messages.auth.twoFactor.settings;
    mocks.meData = undefined;
    mocks.featuresData = undefined;
    mocks.meFetching = true;
    mocks.featuresFetching = true;
    const view = render(wrap(locale));

    expect(screen.getByText(labels.loading)).toBeTruthy();
    expect(screen.queryByText(labels.disabled)).toBeNull();
    expect(screen.queryByText(labels.featureOff)).toBeNull();

    // Failed program.features read with loaded account.me still must not claim program-off.
    mocks.meData = { twoFactorEnabled: false };
    mocks.meFetching = false;
    mocks.featuresFetching = false;
    mocks.featuresError = { message: "Network failure" };
    view.rerender(wrap(locale));
    expect(screen.getByText(labels.loadFailed)).toBeTruthy();
    expect(screen.queryByText(labels.featureOff)).toBeNull();
    fireEvent.click(
      screen.getByRole("button", { name: messages.uiPatterns.retry }),
    );
    expect(mocks.featuresRefetch).toHaveBeenCalledOnce();

    // Failed initial account.me read hides the status badge and offers Retry.
    mocks.meData = undefined;
    mocks.meError = { message: "Account read failed" };
    mocks.featuresData = { EMAIL_2FA: true, EMAIL_DELIVERY_AVAILABLE: true };
    mocks.featuresError = null;
    view.rerender(wrap(locale));
    expect(screen.queryByText(labels.disabled)).toBeNull();
    expect(screen.getByText(labels.loadFailed)).toBeTruthy();
  },
);

it("retains password draft during cached refresh failure while blocking writes", () => {
  const labels = en.auth.twoFactor.settings;
  const view = render(wrap("en"));
  const input = screen.getByLabelText<HTMLInputElement>(labels.currentPassword);
  fireEvent.change(input, { target: { value: "KeepDraft123!" } });

  mocks.featuresError = { message: "Transient read error" };
  view.rerender(wrap("en"));

  expect(input.value).toBe("KeepDraft123!");
  expect(input.disabled).toBe(true);
  expect(screen.getByText(labels.refreshFailed)).toBeTruthy();
  expect(
    screen.getByRole<HTMLButtonElement>("button", { name: labels.disable })
      .disabled,
  ).toBe(true);
  fireEvent.submit(input.closest("form")!);
  expect(mocks.mutate).not.toHaveBeenCalled();
});

it("conceals cached settings on authoritative denial, gates both queries, evicts both caches, re-evicts on failed/rejected Retry, and recovers", async () => {
  mocks.realQueries = true;
  const labels = en.auth.twoFactor.settings;
  render(wrap("en"));
  expect(await screen.findByText(labels.enabled)).toBeTruthy();
  const cachedCount = () =>
    queryClient
      .getQueryCache()
      .findAll({ queryKey: [["account", "me"]], exact: false })
      .concat(
        queryClient
          .getQueryCache()
          .findAll({ queryKey: [["program", "features"]], exact: false }),
      )
      .filter((entry) => entry.state.data !== undefined).length;
  expect(cachedCount()).toBe(2);

  mocks.meError = { message: "Forbidden", data: { code: "FORBIDDEN" } };
  await act(async () => {
    await queryClient.refetchQueries({
      queryKey: [["account", "me"], { type: "query" }],
    });
  });
  expect(await screen.findByText(labels.accessDenied)).toBeTruthy();
  expect(
    screen.getByRole("heading", { level: 2, name: labels.title }),
  ).toBeTruthy();
  expect(
    screen.getByRole("heading", { level: 3, name: labels.accessDenied }),
  ).toBeTruthy();
  expect(screen.queryByText(labels.enabled)).toBeNull();
  expect(screen.queryByLabelText(labels.currentPassword)).toBeNull();
  expect(mocks.meOptions).toHaveBeenLastCalledWith({ enabled: false });
  expect(mocks.featuresOptions).toHaveBeenLastCalledWith({ enabled: false });
  expect(cachedCount()).toBe(0);

  // Invalidation while denied must not trigger background refetches.
  const meFetchesBefore = mocks.meFetches.mock.calls.length;
  const featuresFetchesBefore = mocks.featuresFetches.mock.calls.length;
  await act(async () => {
    await queryClient.invalidateQueries();
  });
  expect(mocks.meFetches.mock.calls.length).toBe(meFetchesBefore);
  expect(mocks.featuresFetches.mock.calls.length).toBe(featuresFetchesBefore);

  // Transport failure after denial keeps settings concealed and re-evicts caches even if features succeeds.
  mocks.meError = { message: "Network error" };
  await act(async () => {
    fireEvent.click(screen.getByRole("button", { name: en.uiPatterns.retry }));
  });
  expect(screen.getByText(labels.accessDenied)).toBeTruthy();
  expect(cachedCount()).toBe(0);

  // Same-turn double-click Retry is deduplicated, and a rejected refetch re-evicts caches.
  mocks.meError = null;
  let rejectMe!: (err: Error) => void;
  const customMeSpy = vi.fn(
    () =>
      new Promise((_resolve, reject) => {
        rejectMe = reject;
      }),
  );
  mocks.customMeRefetch = customMeSpy;
  const retryBtn = screen.getByRole<HTMLButtonElement>("button", {
    name: en.uiPatterns.retry,
  });
  act(() => {
    retryBtn.click();
    retryBtn.click();
  });
  expect(customMeSpy).toHaveBeenCalledTimes(1);
  expect(retryBtn.disabled).toBe(true);
  await act(async () => {
    rejectMe(new Error("Rejected refetch"));
    await Promise.resolve();
  });
  await waitFor(() => expect(retryBtn.disabled).toBe(false));
  expect(screen.getByText(labels.accessDenied)).toBeTruthy();
  expect(cachedCount()).toBe(0);

  // Fresh authorized reads restore controls and re-enable both queries.
  mocks.customMeRefetch = null;
  await act(async () => {
    fireEvent.click(retryBtn);
  });
  expect(await screen.findByText(labels.enabled)).toBeTruthy();
  expect(mocks.meOptions).toHaveBeenLastCalledWith({ enabled: true });
  expect(mocks.featuresOptions).toHaveBeenLastCalledWith({ enabled: true });
});

it("still allows disabling when enabled even if program flag or delivery is off", () => {
  const labels = en.auth.twoFactor.settings;
  mocks.meData = { twoFactorEnabled: true };
  mocks.featuresData = { EMAIL_2FA: false, EMAIL_DELIVERY_AVAILABLE: false };
  render(wrap("en"));
  const input = screen.getByLabelText<HTMLInputElement>(labels.currentPassword);
  fireEvent.change(input, { target: { value: "DisableMe123!" } });
  const button = screen.getByRole<HTMLButtonElement>("button", {
    name: labels.disable,
  });
  expect(button.disabled).toBe(false);
  fireEvent.submit(input.closest("form")!);
  expect(mocks.mutate).toHaveBeenCalledWith({
    enabled: false,
    currentPassword: "DisableMe123!",
  });
});

it("offers read-only retry after an accepted toggle whose post-write refresh fails", async () => {
  const labels = en.auth.twoFactor.settings;
  mocks.meRefetch.mockRejectedValueOnce(new Error("Post-write read failed"));
  render(wrap("en"));

  const input = screen.getByLabelText<HTMLInputElement>(labels.currentPassword);
  fireEvent.change(input, { target: { value: "ValidPass123!" } });
  fireEvent.submit(input.closest("form")!);
  expect(mocks.mutate).toHaveBeenCalledOnce();

  await act(async () => {
    await mocks.onSuccess?.();
    mocks.onSettled?.();
  });

  expect(screen.getByText(labels.saved)).toBeTruthy();
  expect(screen.getByText(labels.savedRefreshFailed)).toBeTruthy();
  expect(input.disabled).toBe(true);

  await act(async () => {
    fireEvent.click(screen.getByRole("button", { name: en.uiPatterns.retry }));
  });
  expect(mocks.mutate).toHaveBeenCalledOnce();
  expect(mocks.meRefetch).toHaveBeenCalledTimes(2);
  expect(screen.queryByText(labels.savedRefreshFailed)).toBeNull();
});

it("clears a stale mutation error as soon as the user edits the password input", () => {
  const labels = en.auth.twoFactor.settings;
  mocks.error = { message: "Current password is incorrect." };
  render(wrap("en"));
  const input = screen.getByLabelText<HTMLInputElement>(labels.currentPassword);
  expect(input.getAttribute("aria-invalid")).toBe("true");
  expect(screen.getByRole("alert").textContent).toBe(
    "Current password is incorrect.",
  );
  fireEvent.change(input, { target: { value: "UpdatedPass123!" } });
  expect(mocks.reset).toHaveBeenCalledOnce();
});

it("falls back to localized actionReview.failed for unmapped Offline update errors in zh", () => {
  mocks.error = { message: "Offline" };
  render(wrap("zh"));
  expect(screen.getByRole("alert").textContent).toBe(zh.actionReview.failed);
  expect(screen.queryByText("Offline")).toBeNull();
});

it("elects a single alert (update.error > features.error), supports suppressReadAlert, and reflects aria-busy on the form", async () => {
  mocks.featuresError = { message: "Features read failed" };
  mocks.error = { message: "Current password is incorrect." };
  const view = render(wrap("en"));

  const form = view.container.querySelector("form")!;
  expect(form.getAttribute("aria-busy")).toBe("false");
  expect(screen.getAllByRole("alert")).toHaveLength(1);
  expect(screen.getByRole("alert").textContent).toBe(
    "Current password is incorrect.",
  );
  await act(async () => {
    fireEvent.click(screen.getByRole("button", { name: en.uiPatterns.retry }));
  });
  expect(mocks.featuresRefetch).toHaveBeenCalledTimes(1);

  mocks.pending = true;
  view.rerender(wrap("en"));
  expect(form.getAttribute("aria-busy")).toBe("true");

  mocks.pending = false;
  mocks.error = null;
  view.rerender(wrap("en", true));
  expect(form.getAttribute("aria-busy")).toBe("false");
  expect(screen.queryAllByRole("alert")).toHaveLength(0);
  expect(screen.getByText(en.auth.twoFactor.settings.refreshFailed)).toBeTruthy();
  await act(async () => {
    fireEvent.click(screen.getByRole("button", { name: en.uiPatterns.retry }));
  });
  expect(mocks.featuresRefetch).toHaveBeenCalledTimes(2);
});

it("downgrades read, update, and syncFailed alerts to passive warning notices when suppressAllAlerts is true", async () => {
  const labels = en.auth.twoFactor.settings;
  mocks.featuresError = { message: "Features read failed" };
  mocks.error = { message: "Current password is incorrect." };
  const view = render(wrap("en", false, true));

  // Suppressed read + update errors emit 0 alerts and no red error notice boxes.
  expect(screen.queryAllByRole("alert")).toHaveLength(0);
  expect(screen.getByText("Current password is incorrect.")).toBeTruthy();
  expect(view.container.querySelectorAll(".border-red-200")).toHaveLength(0);
  const readNotice = screen
    .getByText(labels.refreshFailed)
    .closest(".rounded-lg")!;
  expect(readNotice.className).toContain("border-amber-200");

  // Post-write syncFailed also downgrades to passive warning when suppressAllAlerts is true, then restores alert when lifted.
  mocks.featuresError = null;
  mocks.error = null;
  view.rerender(wrap("en", false, true));
  mocks.meRefetch.mockRejectedValueOnce(new Error("Sync failed"));
  await act(async () => {
    await mocks.onSuccess?.();
    mocks.onSettled?.();
  });
  expect(screen.queryAllByRole("alert")).toHaveLength(0);
  const syncNotice = screen
    .getByText(labels.savedRefreshFailed)
    .closest(".rounded-lg")!;
  expect(syncNotice.className).toContain("border-amber-200");
  expect(syncNotice.className).not.toContain("border-red-200");

  view.rerender(wrap("en", false, false));
  expect(screen.getAllByRole("alert")).toHaveLength(1);
  expect(screen.getByRole("alert").textContent).toContain(
    labels.savedRefreshFailed,
  );
});

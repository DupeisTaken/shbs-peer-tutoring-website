/** @vitest-environment jsdom */
import { act, cleanup, fireEvent, render, screen } from "@testing-library/react";
import { NextIntlClientProvider } from "next-intl";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import en from "../../../../messages/en.json";

const mocks = vi.hoisted(() => ({
  refresh: vi.fn(),
  mutate: vi.fn(),
  isSuccess: false,
  onSuccess: null as null | (() => Promise<void>),
  invTutorMe: vi.fn(),
  invProfileCompletion: vi.fn(),
  invAccountMe: vi.fn(),
  invMyPairings: vi.fn(),
  invSchedule: vi.fn(),
  invAgenda: vi.fn(),
  invAdminTutors: vi.fn(),
  invAdminAccounts: vi.fn(),
}));

vi.mock("next/navigation", () => ({
  useRouter: () => ({ refresh: mocks.refresh }),
}));

vi.mock("~/app/_components/confirm-dialog", () => ({
  useDialog: () => ({
    confirm: vi.fn().mockResolvedValue(true),
    dialog: null,
  }),
}));

vi.mock("~/trpc/react", () => ({
  api: {
    useUtils: () => ({
      tutor: {
        me: { invalidate: mocks.invTutorMe },
        myPairings: { invalidate: mocks.invMyPairings },
        schedule: { invalidate: mocks.invSchedule },
      },
      account: {
        profileCompletion: { invalidate: mocks.invProfileCompletion },
        me: { invalidate: mocks.invAccountMe },
      },
      sessionPlanning: {
        agenda: { invalidate: mocks.invAgenda },
      },
      admin: {
        tutors: { invalidate: mocks.invAdminTutors },
        accounts: { invalidate: mocks.invAdminAccounts },
      },
    }),
    tutor: {
      activateAccount: {
        useMutation: (opts?: { onSuccess?: () => Promise<void> }) => {
          mocks.onSuccess = opts?.onSuccess ?? null;
          return {
            mutate: mocks.mutate,
            reset: vi.fn(),
            isPending: false,
            isSuccess: mocks.isSuccess,
            error: null,
          };
        },
      },
    },
  },
}));

import { TutorActivation } from "./tutor-activation";

describe("TutorActivation cross-view invalidations (#1123)", () => {
  beforeEach(() => {
    vi.clearAllMocks();
    mocks.isSuccess = false;
    mocks.onSuccess = null;
    mocks.invTutorMe.mockResolvedValue(undefined);
    mocks.invProfileCompletion.mockResolvedValue(undefined);
    mocks.invAccountMe.mockResolvedValue(undefined);
    mocks.invMyPairings.mockResolvedValue(undefined);
    mocks.invSchedule.mockResolvedValue(undefined);
    mocks.invAgenda.mockResolvedValue(undefined);
    mocks.invAdminTutors.mockResolvedValue(undefined);
    mocks.invAdminAccounts.mockResolvedValue(undefined);
  });

  afterEach(cleanup);

  it("refreshes router and settles all cross-view cache invalidations even when one rejects", async () => {
    mocks.invAdminTutors.mockRejectedValueOnce(new Error("Transient failure"));

    render(
      <NextIntlClientProvider locale="en" timeZone="UTC" messages={en}>
        <TutorActivation />
      </NextIntlClientProvider>,
    );

    await act(async () => {
      fireEvent.click(
        screen.getByRole("button", { name: en.tutor.activate.available }),
      );
    });
    expect(mocks.mutate).toHaveBeenCalledWith({ available: true });

    await act(async () => {
      await mocks.onSuccess?.();
    });

    expect(mocks.refresh).toHaveBeenCalledTimes(1);
    expect(mocks.invTutorMe).toHaveBeenCalledTimes(1);
    expect(mocks.invProfileCompletion).toHaveBeenCalledTimes(1);
    expect(mocks.invAccountMe).toHaveBeenCalledTimes(1);
    expect(mocks.invMyPairings).toHaveBeenCalledTimes(1);
    expect(mocks.invSchedule).toHaveBeenCalledTimes(1);
    expect(mocks.invAgenda).toHaveBeenCalledTimes(1);
    expect(mocks.invAdminTutors).toHaveBeenCalledTimes(1);
    expect(mocks.invAdminAccounts).toHaveBeenCalledTimes(1);
  });

  it("keeps the saved StatusToast mounted when pending flips to false after router.refresh", () => {
    mocks.isSuccess = true;
    const view = render(
      <NextIntlClientProvider locale="en" timeZone="UTC" messages={en}>
        <TutorActivation pending />
      </NextIntlClientProvider>,
    );
    expect(screen.getByRole("status").getAttribute("data-toast-tone")).toBe(
      "success",
    );
    expect(screen.getByRole("status").textContent).toBe(en.workflows.saved);

    view.rerender(
      <NextIntlClientProvider locale="en" timeZone="UTC" messages={en}>
        <TutorActivation pending={false} />
      </NextIntlClientProvider>,
    );
    expect(screen.queryByText(en.tutor.activate.title)).toBeNull();
    expect(screen.getByRole("status").getAttribute("data-toast-tone")).toBe(
      "success",
    );
    expect(screen.getByRole("status").textContent).toBe(en.workflows.saved);
  });
});

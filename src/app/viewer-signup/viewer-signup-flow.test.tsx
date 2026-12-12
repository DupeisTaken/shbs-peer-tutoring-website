/** @vitest-environment jsdom */
import { act, cleanup, fireEvent, render, screen } from "@testing-library/react";
import { NextIntlClientProvider } from "next-intl";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import en from "../../../messages/en.json";

const mocks = vi.hoisted(() => ({
  startMutateAsync: vi.fn(),
  verifyMutate: vi.fn(),
  captchaRun: vi.fn(),
  observeNamePolicy: vi.fn(),
  startOptions: null as null | { onSuccess?: () => void; onSettled?: () => void },
}));

vi.mock("~/trpc/react", () => ({
  api: {
    viewer: {
      start: {
        useMutation: (opts: typeof mocks.startOptions) => {
          mocks.startOptions = opts;
          return {
            mutateAsync: mocks.startMutateAsync,
            isPending: false,
            error: null,
            reset: vi.fn(),
          };
        },
      },
      verify: {
        useMutation: () => ({
          mutate: mocks.verifyMutate,
          isPending: false,
          error: null,
          reset: vi.fn(),
        }),
      },
    },
  },
}));

vi.mock("~/app/_components/person-name-fields", async () => {
  const React = await import("react");
  return {
    hasPersonNameErrors: () => false,
    ConfiguredPersonNameFields: ({
      onPolicyAvailabilityChange,
      onChange,
    }: {
      onPolicyAvailabilityChange?: (availability: {
        ready: boolean;
        loading: boolean;
        error: boolean;
        states: Record<string, "REQUIRED" | "OPTIONAL" | "HIDDEN">;
      }) => void;
      onChange?: (next: {
        firstName: string;
        lastName: string;
        preferredName: string;
        alternateName: string;
      }) => void;
    }) => {
      const initialized = React.useRef(false);
      React.useEffect(() => {
        if (initialized.current) return;
        initialized.current = true;
        onPolicyAvailabilityChange?.({
          ready: true,
          loading: false,
          error: false,
          states: {
            firstName: "REQUIRED",
            lastName: "REQUIRED",
            preferredName: "OPTIONAL",
            alternateName: "HIDDEN",
          },
        });
        onChange?.({
          firstName: "Jane",
          lastName: "Doe",
          preferredName: "",
          alternateName: "",
        });
      }, [onPolicyAvailabilityChange, onChange]);
      return <div data-testid="person-name-fields" />;
    },
    useNameFieldPresentation: () => ({
      ready: true,
      states: {
        firstName: "REQUIRED",
        lastName: "REQUIRED",
        preferredName: "OPTIONAL",
        alternateName: "HIDDEN",
      },
      hasLatinFields: false,
      observe: mocks.observeNamePolicy,
    }),
  };
});

vi.mock("~/app/_components/signup-captcha", () => ({
  useSignupCaptcha: () => ({
    pending: false,
    run: mocks.captchaRun,
    dialog: null,
  }),
}));

vi.mock("~/app/_components/profile-policy-hint", () => ({
  ProfilePolicyHint: () => null,
}));

vi.mock("~/app/register/invitation-receipt", () => ({
  InvitationReceipt: () => <div data-testid="receipt" />,
}));

import { ViewerSignupFlow } from "./viewer-signup-flow";

describe("ViewerSignupFlow bounds and synchronous sendIdentityCode lock (#1122)", () => {
  beforeEach(() => {
    vi.clearAllMocks();
    mocks.startOptions = null;
  });

  afterEach(cleanup);

  it("enforces maxLength=200 on affiliation and prevents same-tick double submits via ref lock", async () => {
    let resolveRun!: () => void;
    mocks.captchaRun.mockImplementation(
      (action: (grant: string | undefined) => Promise<unknown>) =>
        new Promise<void>((resolve) => {
          resolveRun = () => {
            void action(undefined);
            resolve();
          };
        }),
    );
    mocks.startMutateAsync.mockResolvedValue(undefined);

    render(
      <NextIntlClientProvider locale="en" timeZone="UTC" messages={en}>
        <ViewerSignupFlow />
      </NextIntlClientProvider>,
    );

    const affInput = document.getElementById("obs-aff") as HTMLInputElement;
    expect(affInput).not.toBeNull();
    expect(affInput.maxLength).toBe(200);

    fireEvent.change(affInput, { target: { value: "School Administration" } });
    const emailInput = document.getElementById("obs-email") as HTMLInputElement;
    fireEvent.change(emailInput, { target: { value: "observer@example.edu" } });

    const submitBtn = screen.getByRole("button", {
      name: en.public.viewerSignup.sendCode,
    });

    // Two same-tick submits must only invoke captcha.run once!
    fireEvent.click(submitBtn);
    fireEvent.click(submitBtn);
    expect(mocks.captchaRun).toHaveBeenCalledTimes(1);

    // After the run settles, the lock releases so a subsequent submit is allowed.
    await act(async () => {
      resolveRun();
      mocks.startOptions?.onSettled?.();
    });

    fireEvent.click(submitBtn);
    expect(mocks.captchaRun).toHaveBeenCalledTimes(2);
  });
});

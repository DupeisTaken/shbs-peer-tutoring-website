/** @vitest-environment jsdom */
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { cleanup, fireEvent, render, screen } from "@testing-library/react";
import { NextIntlClientProvider } from "next-intl";
import en from "../../../messages/en.json";
import { RegisterFlow } from "./register-flow";

const mocks = vi.hoisted(() => ({
  enter: vi.fn(),
  enterOnSuccess: undefined as
    | ((data: { kind: "staff" }) => void)
    | undefined,
  sendEmailCode: vi.fn(),
  sendVerification: vi.fn(),
  resolveRemembered: vi.fn(async () => null),
}));

vi.mock("./actions", () => ({
  resolveRememberedInvitation: mocks.resolveRemembered,
}));

vi.mock("./invitation-redemption", () => ({
  InvitationRedemption: () => <div>Invitation redemption</div>,
}));

vi.mock("~/trpc/react", () => ({
  api: {
    accountInvitation: {
      enter: {
        useMutation: (opts?: {
          onSuccess?: (data: { kind: "staff" }) => void;
          onSettled?: (data?: unknown) => void;
        }) => {
          mocks.enterOnSuccess = opts?.onSuccess;
          return {
            mutate: (input: unknown) => {
              mocks.enter(input);
              opts?.onSuccess?.({ kind: "staff" });
              opts?.onSettled?.({ kind: "staff" });
            },
            isPending: false,
            error: null,
            reset: vi.fn(),
          };
        },
      },
      sendVerification: {
        useMutation: () => ({
          mutate: mocks.sendVerification,
          isPending: false,
          error: null,
          reset: vi.fn(),
        }),
      },
    },
    registration: {
      sendEmailCode: {
        useMutation: () => ({
          mutate: mocks.sendEmailCode,
          isPending: false,
          error: null,
          reset: vi.fn(),
        }),
      },
    },
  },
}));

describe("RegisterFlow validation (#1220)", () => {
  beforeEach(() => {
    vi.clearAllMocks();
  });

  afterEach(() => {
    cleanup();
  });

  it("resets Step 1 validation errors on Step 1 -> Step 2 transition, rejects domainless email, and trims valid email", () => {
    render(
      <NextIntlClientProvider locale="en" timeZone="UTC" messages={en}>
        <RegisterFlow />
      </NextIntlClientProvider>,
    );

    // Step 1: submit blank code -> triggers attempted validation error.
    fireEvent.click(
      screen.getByRole("button", { name: en.accountInvitation.continue }),
    );
    expect(
      screen.getByText(en.formValidation.enterInvitationCode),
    ).toBeTruthy();

    // Enter valid code and continue to Step 2.
    fireEvent.change(screen.getByRole("textbox"), {
      target: { value: "AB2CD" },
    });
    fireEvent.click(
      screen.getByRole("button", { name: en.accountInvitation.continue }),
    );
    expect(mocks.enter).toHaveBeenCalledWith({ code: "AB2CD" });

    // Step 2: Email must NOT immediately be highlighted invalid from Step 1's attempted state,
    // and must remain empty and editable (never prefilled with a leaked boundEmail).
    const emailInput = screen.getByLabelText<HTMLInputElement>(
      new RegExp(`^${en.accountInvitation.email}`),
    );
    expect(emailInput.value).toBe("");
    expect(emailInput.readOnly).toBe(false);
    expect(emailInput.getAttribute("aria-invalid")).toBeNull();
    expect(screen.queryByText(en.formValidation.enterValidEmail)).toBeNull();

    // Domainless email `a@b` must fail client validation before hitting server.
    fireEvent.change(emailInput, { target: { value: "a@b" } });
    fireEvent.click(
      screen.getByRole("button", {
        name: en.accountInvitation.sendVerification,
      }),
    );
    expect(mocks.sendEmailCode).not.toHaveBeenCalled();
    expect(emailInput.getAttribute("aria-invalid")).toBe("true");
    expect(screen.getByText(en.formValidation.enterValidEmail)).toBeTruthy();

    // Valid email with whitespace must be trimmed before calling sendEmailCode.
    fireEvent.change(emailInput, { target: { value: "  tutor@school.edu  " } });
    fireEvent.click(
      screen.getByRole("button", {
        name: en.accountInvitation.sendVerification,
      }),
    );
    expect(mocks.sendEmailCode).toHaveBeenCalledExactlyOnceWith({
      code: "AB2CD",
      email: "tutor@school.edu",
    });
  });
});

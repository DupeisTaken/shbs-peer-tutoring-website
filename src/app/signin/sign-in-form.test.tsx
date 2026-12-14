// @vitest-environment jsdom
import {
  cleanup,
  fireEvent,
  render,
  screen,
  waitFor,
} from "@testing-library/react";
import { afterEach, expect, it, vi } from "vitest";
const mockAction = vi.hoisted(() => vi.fn());
vi.mock("./actions", () => ({ signInAction: mockAction }));
vi.mock("next-intl", () => ({ useTranslations: () => (key: string) => key }));
import { SignInForm } from "./sign-in-form";
afterEach(cleanup);

function fillCredentials(container: HTMLElement) {
  const idInput = container.querySelector<HTMLInputElement>("[name=identifier]")!;
  const pwInput = container.querySelector<HTMLInputElement>("[name=password]")!;
  idInput.value = "student@example.test";
  pwInput.value = "Password123!";
}

it("keeps password submit enabled for browser autofill, highlights empty fields on submit, and omits hidden userId/email on the 2FA step", async () => {
  const destination = "/admin/approvals?request=one#details";
  mockAction
    .mockResolvedValueOnce({
      step: "code",
      email: "s***@example.test",
      resendsRemaining: 3,
    })
    .mockResolvedValueOnce({
      step: "code",
      email: "s***@example.test",
      error: "Invalid code",
      resendsRemaining: 3,
    });
  const { container } = render(<SignInForm callbackUrl={destination} />);
  expect(
    screen.getByRole<HTMLButtonElement>("button", { name: "signIn" }).disabled,
  ).toBe(false);
  expect(
    container.querySelector<HTMLInputElement>("[name=callbackUrl]")?.value,
  ).toBe(destination);
  // Submitting blank credentials highlights both fields instead of dispatching.
  fireEvent.submit(container.querySelector("form")!);
  expect(
    container.querySelector("[name=identifier]")?.getAttribute("aria-invalid"),
  ).toBe("true");
  expect(
    container.querySelector("[name=password]")?.getAttribute("aria-invalid"),
  ).toBe("true");
  expect(mockAction).not.toHaveBeenCalled();

  // Autofilled DOM values submit cleanly without requiring synthetic onChange.
  fillCredentials(container);
  fireEvent.submit(container.querySelector("form")!);
  await screen.findByText("twoFactor.title");
  expect(container.querySelector("[name=userId]")).toBeNull();
  expect(container.querySelector("[name=email]")).toBeNull();
  expect(
    container.querySelector<HTMLInputElement>("[name=callbackUrl]")?.value,
  ).toBe(destination);
  fireEvent.change(screen.getByRole("textbox"), { target: { value: "1234" } });
  fireEvent.submit(container.querySelector("form")!);
  await waitFor(() =>
    expect(screen.getByRole("alert").textContent).toBe("Invalid code"),
  );
  expect(
    container.querySelector<HTMLInputElement>("[name=callbackUrl]")?.value,
  ).toBe(destination);
  expect(screen.getByRole("link").getAttribute("href")).toBe(
    `/signin?callbackUrl=${encodeURIComponent(destination)}`,
  );
});

it("offers Resend Code with cooldown feedback and disables when resends are exhausted", async () => {
  mockAction.mockReset();
  mockAction
    .mockResolvedValueOnce({
      step: "code",
      email: "s***@example.test",
      resendsRemaining: 2,
    })
    .mockResolvedValueOnce({
      step: "code",
      email: "s***@example.test",
      notice: "twoFactor.resent",
      resendsRemaining: 0,
      resendCooldownSeconds: 30,
      resendToken: 1,
    });
  const { container } = render(<SignInForm />);
  fillCredentials(container);
  fireEvent.submit(container.querySelector("form")!);
  await screen.findByText("twoFactor.title");
  const resendBtn = screen.getByRole<HTMLButtonElement>("button", {
    name: "twoFactor.resend",
  });
  expect(resendBtn.disabled).toBe(false);
  fireEvent.submit(resendBtn.closest("form")!);
  await waitFor(() =>
    expect(screen.getByRole("status").textContent).toBe("twoFactor.resent"),
  );
  const cooldownBtn = screen.getByRole<HTMLButtonElement>("button", {
    name: "twoFactor.resendCooldown",
  });
  expect(cooldownBtn.disabled).toBe(true);
  const timer = cooldownBtn.querySelector('[role="timer"]');
  expect(timer?.getAttribute("aria-live")).toBe("off");
  expect(timer?.className).toContain("tabular-nums");
});

it.each([
  ["typed", "00-12", "0012"],
  ["typed", "ab1od", "AB10D"],
  ["pasted", " 00-12 ", "0012"],
])("keeps Verify enabled, highlights invalid codes, and accepts %s normalized code %s", async (method, raw, expected) => {
  mockAction.mockReset();
  mockAction.mockResolvedValueOnce({
    step: "code",
    email: "s***@example.test",
    resendsRemaining: 3,
  });
  const { container } = render(<SignInForm />);
  fillCredentials(container);
  fireEvent.submit(container.querySelector("form")!);
  await screen.findByText("twoFactor.title");
  const input = screen.getByRole<HTMLInputElement>("textbox");
  const verify = screen.getByRole<HTMLButtonElement>("button", {
    name: "twoFactor.verify",
  });
  expect(verify.disabled).toBe(false);
  fireEvent.submit(verify.closest("form")!);
  expect(input.getAttribute("aria-invalid")).toBe("true");
  expect(mockAction).toHaveBeenCalledTimes(1);
  if (method === "pasted")
    fireEvent.paste(input, { clipboardData: { getData: () => raw } });
  else
    fireEvent.change(input, { target: { value: raw } });
  expect(input.value).toBe(expected);
  expect(input.getAttribute("aria-invalid")).toBe("false");
  fireEvent.change(input, { target: { value: "00" } });
  expect(input.getAttribute("aria-invalid")).toBe("true");
});

it("blocks duplicate form submission while useActionState is pending (#1220)", async () => {
  mockAction.mockReset();
  let resolveAction!: (value: { step: "password"; error?: string }) => void;
  mockAction.mockImplementationOnce(
    () =>
      new Promise((resolve) => {
        resolveAction = resolve;
      }),
  );
  const { container } = render(<SignInForm />);
  fillCredentials(container);
  const form = container.querySelector("form")!;
  fireEvent.submit(form);
  await waitFor(() =>
    expect(
      screen.getByRole<HTMLButtonElement>("button", { name: "signingIn" })
        .disabled,
    ).toBe(true),
  );
  // Programmatic / Enter-key submit while pending must be prevented.
  const secondSubmit = new Event("submit", { bubbles: true, cancelable: true });
  form.dispatchEvent(secondSubmit);
  expect(secondSubmit.defaultPrevented).toBe(true);
  expect(mockAction).toHaveBeenCalledTimes(1);
  resolveAction({ step: "password", error: "Bad credentials" });
  await screen.findByText("Bad credentials");
});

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

it("keeps password submit enabled for browser autofill and omits hidden userId/email on the 2FA step", async () => {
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
  fireEvent.submit(container.querySelector("form")!);
  await screen.findByText("twoFactor.title");
  expect(container.querySelector("[name=userId]")).toBeNull();
  expect(container.querySelector("[name=email]")).toBeNull();
  expect(
    container.querySelector<HTMLInputElement>("[name=callbackUrl]")?.value,
  ).toBe(destination);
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
  expect(
    screen.getByRole<HTMLButtonElement>("button", {
      name: "twoFactor.resendCooldown",
    }).disabled,
  ).toBe(true);
});

it.each([
  ["typed", "00-12", "0012"],
  ["typed", "ab1od", "AB10D"],
  ["pasted", " 00-12 ", "0012"],
])("enables email verification for %s normalized code %s", async (method, raw, expected) => {
  mockAction.mockReset();
  mockAction.mockResolvedValueOnce({
    step: "code",
    email: "s***@example.test",
    resendsRemaining: 3,
  });
  const { container } = render(<SignInForm />);
  fireEvent.submit(container.querySelector("form")!);
  await screen.findByText("twoFactor.title");
  const input = screen.getByRole<HTMLInputElement>("textbox");
  const verify = screen.getByRole<HTMLButtonElement>("button", {
    name: "twoFactor.verify",
  });
  expect(verify.disabled).toBe(true);
  if (method === "pasted")
    fireEvent.paste(input, { clipboardData: { getData: () => raw } });
  else
    fireEvent.change(input, { target: { value: raw } });
  expect(input.value).toBe(expected);
  expect(verify.disabled).toBe(false);
  fireEvent.change(input, { target: { value: "00" } });
  expect(verify.disabled).toBe(true);
});

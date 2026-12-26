// @vitest-environment jsdom
import {
  cleanup,
  fireEvent,
  render,
  screen,
  waitFor,
} from "@testing-library/react";
import { afterEach, expect, it, vi } from "vitest";
import en from "../../../messages/en.json";
import zh from "../../../messages/zh.json";
import type { SignInState } from "./actions";

const mocks = vi.hoisted(() => ({
  action: vi.fn(),
  catalog: null as Record<string, unknown> | null,
}));
vi.mock("./actions", () => ({ signInAction: mocks.action }));
vi.mock("next-intl", () => ({
  useTranslations: (namespace?: string) => (key: string) => {
    if (!mocks.catalog) return key;
    const parts = namespace ? [namespace, ...key.split(".")] : key.split(".");
    let cur: unknown = mocks.catalog;
    for (const part of parts) {
      if (!cur || typeof cur !== "object" || !(part in cur)) return key;
      cur = (cur as Record<string, unknown>)[part];
    }
    return typeof cur === "string" ? cur : key;
  },
}));
import { SignInForm } from "./sign-in-form";
afterEach(() => {
  cleanup();
  mocks.catalog = null;
});

function fillCredentials(container: HTMLElement) {
  const idInput = container.querySelector<HTMLInputElement>("[name=identifier]")!;
  const pwInput = container.querySelector<HTMLInputElement>("[name=password]")!;
  idInput.value = "student@example.test";
  pwInput.value = "Password123!";
}

it("keeps password submit enabled for browser autofill, highlights empty fields on submit, and omits hidden userId/email on the 2FA step", async () => {
  const destination = "/admin/approvals?request=one#details";
  mocks.action
    .mockResolvedValueOnce({
      step: "code",
      email: "s***@example.test",
      resendsRemaining: 3,
    })
    .mockResolvedValueOnce({
      step: "code",
      email: "s***@example.test",
      errorKey: "twoFactor.invalid",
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
  expect(mocks.action).not.toHaveBeenCalled();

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
    expect(screen.getByRole("alert").textContent).toBe("twoFactor.invalid"),
  );
  expect(
    container.querySelector<HTMLInputElement>("[name=callbackUrl]")?.value,
  ).toBe(destination);
  expect(screen.getByRole("link").getAttribute("href")).toBe(
    `/signin?callbackUrl=${encodeURIComponent(destination)}`,
  );
});

it("offers Resend Code with cooldown feedback and disables when resends are exhausted", async () => {
  mocks.action.mockReset();
  mocks.action
    .mockResolvedValueOnce({
      step: "code",
      email: "s***@example.test",
      resendsRemaining: 2,
    })
    .mockResolvedValueOnce({
      step: "code",
      email: "s***@example.test",
      noticeKey: "twoFactor.resent",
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
  mocks.action.mockReset();
  mocks.action.mockResolvedValueOnce({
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
  expect(mocks.action).toHaveBeenCalledTimes(1);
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
  mocks.action.mockReset();
  let resolveAction!: (value: SignInState) => void;
  mocks.action.mockImplementationOnce(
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
  expect(mocks.action).toHaveBeenCalledTimes(1);
  resolveAction({ step: "password", errorKey: "invalidCredentials" });
  await screen.findByText("invalidCredentials");
});

it("re-translates active server errors and 2FA notices immediately when the UI locale changes", async () => {
  mocks.action.mockReset();
  mocks.catalog = en;
  mocks.action.mockResolvedValueOnce({
    step: "password",
    errorKey: "invalidCredentials",
  });

  const view = render(<SignInForm />);
  fillCredentials(view.container);
  fireEvent.submit(view.container.querySelector("form")!);

  await waitFor(() =>
    expect(screen.getByRole("alert").textContent).toBe(
      en.auth.invalidCredentials,
    ),
  );

  // Switch active translator to Chinese without resubmitting.
  mocks.catalog = zh;
  view.rerender(<SignInForm />);
  expect(screen.getByRole("alert").textContent).toBe(
    zh.auth.invalidCredentials,
  );
  expect(mocks.action).toHaveBeenCalledTimes(1);

  // Also verify 2FA step notice and error re-translate live on locale switch.
  mocks.catalog = en;
  mocks.action.mockResolvedValueOnce({
    step: "code",
    email: "s***@example.test",
    noticeKey: "twoFactor.resent",
    errorKey: "twoFactor.invalid",
    resendsRemaining: 1,
  });
  view.rerender(<SignInForm />);
  fillCredentials(view.container);
  fireEvent.submit(view.container.querySelector("form")!);

  await waitFor(() => {
    expect(screen.getByRole("status").textContent).toBe(
      en.auth.twoFactor.resent,
    );
    expect(screen.getByRole("alert").textContent).toBe(
      en.auth.twoFactor.invalid,
    );
  });

  mocks.catalog = zh;
  view.rerender(<SignInForm />);
  expect(screen.getByRole("status").textContent).toBe(zh.auth.twoFactor.resent);
  expect(screen.getByRole("alert").textContent).toBe(zh.auth.twoFactor.invalid);
});

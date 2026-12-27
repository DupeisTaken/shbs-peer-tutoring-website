// @vitest-environment jsdom
import { Component, type ReactNode } from "react";
import { renderToString } from "react-dom/server";
import { afterEach, expect, it, vi } from "vitest";
import { cleanup, fireEvent, render, screen, waitFor } from "@testing-library/react";
import { NextIntlClientProvider } from "next-intl";
import en from "../../../messages/en.json";
import zh from "../../../messages/zh.json";
import { ResetPasswordForm } from "./reset-password-form";
import type { ResetState } from "./actions";

const mocks = vi.hoisted(() => {
  const action = vi.fn<(...args: unknown[]) => Promise<ResetState>>();
  const attachFormAction = <T extends (...args: unknown[]) => unknown>(
    fn: T,
  ): T =>
    Object.assign(fn, {
      $$FORM_ACTION: (prefix: string) => {
        const data = new FormData();
        data.append(`$ACTION_ID_${prefix}synthetic_reset`, "");
        return {
          name: `$ACTION_ID_${prefix}synthetic_reset`,
          action: "",
          encType: "multipart/form-data",
          method: "POST",
          data,
        };
      },
      bind(thisArg: unknown, ...boundArgs: unknown[]) {
        return attachFormAction(
          Function.prototype.bind.call(fn, thisArg, ...boundArgs) as T,
        );
      },
    });
  const serverRef = attachFormAction((...args: unknown[]) => action(...args));
  return { action, serverRef };
});
vi.mock("./actions", () => ({
  resetPasswordAction: mocks.serverRef,
}));

afterEach(cleanup);

it.each([
  { locale: "en" as const, messages: en },
  { locale: "zh" as const, messages: zh },
])(
  "enforces 8–1024 client bounds, keeps submit enabled for autofill, and localizes all server error codes ($locale)",
  async ({ locale, messages }) => {
    mocks.action.mockReset();
    render(
      <NextIntlClientProvider locale={locale} messages={messages}>
        <ResetPasswordForm token="synthetic-token" />
      </NextIntlClientProvider>,
    );
    const password = screen.getByLabelText<HTMLInputElement>(
      new RegExp(`^${messages.auth.reset.fields.newPassword}`),
    );
    const confirm = screen.getByLabelText<HTMLInputElement>(
      messages.auth.reset.fields.confirmPassword,
    );
    const submit = screen.getByRole<HTMLButtonElement>("button", {
      name: messages.auth.reset.submit,
    });
    expect(submit.disabled).toBe(false);
    expect(password.minLength).toBe(8);
    expect(password.maxLength).toBe(1024);
    expect(confirm.minLength).toBe(8);
    expect(confirm.maxLength).toBe(1024);
    expect(password.getAttribute("aria-describedby")).toBe(
      "reset-password-length",
    );
    expect(screen.getByText(/8–1024/)).toBeTruthy();

    fireEvent.change(password, { target: { value: "a".repeat(1024) } });
    fireEvent.change(confirm, { target: { value: "a".repeat(1024) } });
    expect(submit.disabled).toBe(false);

    const cases: Array<[Exclude<ResetState, { ok: true } | undefined>, string]> = [
      [{ error: "raw", code: "invalid-link" }, messages.auth.reset.errors.invalidLink],
      [{ error: "raw", code: "mismatch" }, messages.auth.reset.errors.mismatch],
      [{ error: "raw", code: "rate-limited" }, messages.auth.reset.errors.rateLimited],
      [
        { error: "raw", code: "password-too-common" },
        messages.auth.reset.errors.passwordTooCommon,
      ],
      [
        { error: "raw", code: "password-matches-identity" },
        messages.auth.reset.errors.passwordMatchesIdentity,
      ],
      [
        { error: "raw", code: "password-policy" },
        messages.auth.reset.errors.passwordPolicy,
      ],
      [
        { error: "raw", code: "password-length" },
        messages.auth.reset.passwordLength
          .replace("{min}", "8")
          .replace("{max}", "1024"),
      ],
    ];
    for (const [returned, expectedText] of cases) {
      mocks.action.mockResolvedValueOnce(returned);
      fireEvent.submit(submit.closest("form")!);
      await waitFor(() => {
        const alert = screen.getByRole("alert");
        expect(alert.textContent).toBe(expectedText);
        expect(alert.className).toContain("text-red-700");
      });
    }
  },
);

class TestErrorBoundary extends Component<
  { children: ReactNode; onError: (error: unknown) => void },
  { hasError: boolean }
> {
  state = { hasError: false };
  static getDerivedStateFromError() {
    return { hasError: true };
  }
  componentDidCatch(error: unknown) {
    this.props.onError(error);
  }
  render() {
    return this.state.hasError ? <div data-testid="caught" /> : this.props.children;
  }
}

it.each([
  { locale: "en" as const, messages: en },
  { locale: "zh" as const, messages: zh },
])(
  "recovers from Server Action 503/network errors while preserving entered passwords ($locale)",
  async ({ locale, messages }) => {
    mocks.action
      .mockReset()
      .mockRejectedValueOnce(new Error("503 Service Unavailable"));
    render(
      <NextIntlClientProvider locale={locale} messages={messages}>
        <ResetPasswordForm token="synthetic-token" />
      </NextIntlClientProvider>,
    );
    const password = screen.getByLabelText<HTMLInputElement>(
      new RegExp(`^${messages.auth.reset.fields.newPassword}`),
    );
    const confirm = screen.getByLabelText<HTMLInputElement>(
      messages.auth.reset.fields.confirmPassword,
    );
    const submit = screen.getByRole<HTMLButtonElement>("button", {
      name: messages.auth.reset.submit,
    });
    fireEvent.change(password, { target: { value: "StrongPass123!" } });
    fireEvent.change(confirm, { target: { value: "StrongPass123!" } });
    fireEvent.submit(submit.closest("form")!);

    const alert = await screen.findByRole("alert");
    expect(alert.textContent).toBe(messages.errorRecovery.network);
    expect(alert.className).toContain("text-red-700");
    expect(password.value).toBe("StrongPass123!");
    expect(confirm.value).toBe("StrongPass123!");
    expect(submit.disabled).toBe(false);
    expect(mocks.action).toHaveBeenCalledTimes(1);

    // Retrying after a client network error passes undefined (not { clientNetworkError: true }) as prevState.
    mocks.action.mockResolvedValueOnce({
      ok: true,
      username: "reset-user",
      email: "reset@example.test",
    });
    fireEvent.submit(submit.closest("form")!);
    await screen.findByText(messages.auth.reset.success);
    expect(mocks.action).toHaveBeenCalledTimes(2);
    expect(mocks.action.mock.calls[1]?.[0]).toBeUndefined();
  },
);

it("blocks rapid double-submits while pending and recovers from synchronous throws", async () => {
  mocks.action.mockReset();
  let resolveInFlight!: (value: ResetState) => void;
  mocks.action.mockImplementationOnce(
    () =>
      new Promise<ResetState>((resolve) => {
        resolveInFlight = resolve;
      }),
  );
  render(
    <NextIntlClientProvider locale="en" messages={en}>
      <ResetPasswordForm token="synthetic-token" />
    </NextIntlClientProvider>,
  );
  const password = screen.getByLabelText<HTMLInputElement>(
    new RegExp(`^${en.auth.reset.fields.newPassword}`),
  );
  const confirm = screen.getByLabelText<HTMLInputElement>(
    en.auth.reset.fields.confirmPassword,
  );
  const submit = screen.getByRole<HTMLButtonElement>("button", {
    name: en.auth.reset.submit,
  });
  const form = submit.closest("form")!;
  fireEvent.change(password, { target: { value: "StrongPass123!" } });
  fireEvent.change(confirm, { target: { value: "StrongPass123!" } });

  // Two synchronous submits invoke the server action exactly once.
  fireEvent.submit(form);
  fireEvent.submit(form);
  expect(mocks.action).toHaveBeenCalledTimes(1);
  expect(submit.disabled).toBe(true);

  resolveInFlight({ error: "raw", code: "rate-limited" });
  await waitFor(() => {
    expect(screen.getByRole("alert").textContent).toBe(
      en.auth.reset.errors.rateLimited,
    );
    expect(submit.disabled).toBe(false);
  });

  // Synchronous throw resets pending state cleanly and renders network recovery alert.
  mocks.action.mockImplementationOnce(() => {
    throw new Error("sync transport boom");
  });
  fireEvent.submit(form);
  await waitFor(() => {
    expect(screen.getByRole("alert").textContent).toBe(en.errorRecovery.network);
    expect(submit.disabled).toBe(false);
  });
  expect(mocks.action).toHaveBeenCalledTimes(2);
});

it("rethrows Next.js redirect errors from resetPasswordAction", async () => {
  const redirectErr = Object.assign(new Error("NEXT_REDIRECT"), {
    digest: "NEXT_REDIRECT;replace;/signin;307;",
  });
  mocks.action.mockReset().mockRejectedValueOnce(redirectErr);
  const caught = vi.fn();
  const consoleError = vi
    .spyOn(console, "error")
    .mockImplementation(() => undefined);
  try {
    render(
      <NextIntlClientProvider locale="en" messages={en}>
        <TestErrorBoundary onError={caught}>
          <ResetPasswordForm token="synthetic-token" />
        </TestErrorBoundary>
      </NextIntlClientProvider>,
    );
    const password = screen.getByLabelText<HTMLInputElement>(
      new RegExp(`^${en.auth.reset.fields.newPassword}`),
    );
    const confirm = screen.getByLabelText<HTMLInputElement>(
      en.auth.reset.fields.confirmPassword,
    );
    fireEvent.change(password, { target: { value: "StrongPass123!" } });
    fireEvent.change(confirm, { target: { value: "StrongPass123!" } });
    fireEvent.submit(password.closest("form")!);
    await screen.findByTestId("caught");
    expect(caught).toHaveBeenCalledWith(redirectErr);
  } finally {
    consoleError.mockRestore();
  }
});

it("preserves React Server Action hidden $ACTION fields during SSR for progressive enhancement and recovery acceptance", () => {
  const html = renderToString(
    <NextIntlClientProvider locale="en" messages={en}>
      <ResetPasswordForm token="synthetic-token" />
    </NextIntlClientProvider>,
  );
  expect(html).toContain('name="token"');
  expect(html).toMatch(/name="\$ACTION_ID_[^"]*synthetic_reset"/);
  expect(html).toContain('name="$ACTION_KEY"');
});

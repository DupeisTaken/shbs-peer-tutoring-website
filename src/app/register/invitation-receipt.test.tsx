/** @vitest-environment jsdom */
import { afterEach, beforeEach, expect, it, vi } from "vitest";
import {
  act,
  cleanup,
  fireEvent,
  render,
  screen,
  waitFor,
} from "@testing-library/react";
import { NextIntlClientProvider } from "next-intl";
import en from "../../../messages/en.json";
import zh from "../../../messages/zh.json";
import { InvitationReceipt } from "./invitation-receipt";

const state = vi.hoisted(() => ({
  remember: vi.fn(),
  replace: vi.fn(),
  send: vi.fn(),
  pending: false,
  settled: undefined as (() => void) | undefined,
  error: null as null | { message: string },
}));
vi.mock("next/navigation", () => ({
  useRouter: () => ({ replace: state.replace }),
}));
vi.mock("./actions", () => ({ rememberInvitation: state.remember }));
vi.mock("~/trpc/react", () => ({
  api: {
    accountInvitation: {
      email: {
        useMutation: (options: { onSettled: () => void }) => {
          state.settled = options.onSettled;
          return {
            mutate: state.send,
            isPending: state.pending,
            isSuccess: false,
            error: state.error,
          };
        },
      },
    },
  },
}));
const invitation = {
  invitationId: "receipt123",
  code: "AB3D7",
  proof: "a".repeat(64),
  email: "verified@example.test",
};
const view = (locale: "en" | "zh" = "en", tuteeSignup = false) => (
  <NextIntlClientProvider locale={locale} messages={locale === "en" ? en : zh}>
    <InvitationReceipt invitation={invitation} tuteeSignup={tuteeSignup} />
  </NextIntlClientProvider>
);
beforeEach(() => {
  state.remember.mockReset().mockResolvedValue(undefined);
  state.replace.mockReset();
  state.send.mockReset();
  state.pending = false;
  state.error = null;
  Object.defineProperty(HTMLDialogElement.prototype, "showModal", {
    configurable: true,
    value: function (this: HTMLDialogElement) {
      this.setAttribute("open", "");
    },
  });
  Object.defineProperty(HTMLDialogElement.prototype, "close", {
    configurable: true,
    value: function (this: HTMLDialogElement) {
      this.removeAttribute("open");
    },
  });
  Object.defineProperty(navigator, "clipboard", {
    configurable: true,
    value: { writeText: vi.fn().mockResolvedValue(undefined) },
  });
});
afterEach(cleanup);

it.each(["en", "zh"] as const)(
  "keeps the %s account-review action directly reachable on a tutee receipt and locks it during email send",
  async (locale) => {
    const messages = locale === "en" ? en : zh;
    const { rerender } = render(view(locale, true));
    expect(screen.queryByRole("dialog")).toBeNull();
    expect(screen.getByText(messages.survey.reviewHelp)).toBeTruthy();
    const link = await screen.findByRole("link", {
      name: messages.survey.stepReview,
    });
    const href = link.getAttribute("href");
    fireEvent.click(
      screen.getByRole("button", {
        name: messages.accountInvitation.backupCodeHelp,
      }),
    );
    expect(
      screen.getByRole("dialog", {
        name: messages.accountInvitation.pageTitle,
      }),
    ).toBeTruthy();
    fireEvent.click(
      screen.getByRole("button", { name: messages.accountInvitation.close }),
    );
    expect(screen.queryByRole("dialog")).toBeNull();
    expect(
      screen
        .getByRole("link", { name: messages.survey.stepReview })
        .getAttribute("href"),
    ).toBe(href);
    state.pending = true;
    rerender(view(locale, true));
    expect(
      screen.queryByRole("link", { name: messages.survey.stepReview }),
    ).toBeNull();
    expect(
      screen
        .getByRole("button", { name: messages.survey.stepReview })
        .hasAttribute("disabled"),
    ).toBe(true);
    expect(state.send).not.toHaveBeenCalled();
  },
);

it("admits one email write per click burst and allows retry after failure", async () => {
  const { rerender } = render(view());
  await screen.findByRole("link", {
    name: en.accountInvitation.continueSignup,
  });
  fireEvent.click(
    screen.getByRole("button", { name: en.accountInvitation.backupCodeHelp }),
  );
  const send = screen.getByRole("button", {
    name: en.accountInvitation.emailCode,
  });
  fireEvent.click(send);
  fireEvent.click(send);
  expect(state.send).toHaveBeenCalledTimes(1);
  state.error = { message: "SIGNUP_MAIL_FAILED" };
  state.settled!();
  rerender(view());
  fireEvent.click(send);
  expect(state.send).toHaveBeenCalledTimes(2);
  expect(screen.getByText(invitation.code)).toBeTruthy();
});

it.each(["en", "zh"] as const)(
  "renders %s inline confirmation first and opens a dedicated backup code modal on demand",
  async (locale) => {
    const t = (locale === "en" ? en : zh).accountInvitation;
    render(view(locale));
    expect(screen.queryByRole("dialog")).toBeNull();
    expect(screen.getByRole("heading", { name: t.receiptTitle })).toBeTruthy();
    const link = await screen.findByRole("link", { name: t.continueSignup });
    expect(link.getAttribute("href")).toBe(
      "/register-account?invitation=receipt123&code=AB3D7",
    );
    expect(link.getAttribute("href")).not.toContain(invitation.proof);
    expect(state.send).not.toHaveBeenCalled();
    expect(state.remember).toHaveBeenCalledWith({
      invitationId: invitation.invitationId,
      proof: invitation.proof,
    });
    expect(state.replace).toHaveBeenCalledWith(
      "/register-account?invitation=receipt123&code=AB3D7",
    );
    const backupTrigger = screen.getByRole("button", {
      name: t.backupCodeHelp,
    });
    fireEvent.click(backupTrigger);
    expect(screen.getByRole("dialog", { name: t.pageTitle })).toBeTruthy();
    expect(screen.getByText(t.backupCodeModalHelp)).toBeTruthy();
    expect(screen.getByText(invitation.code)).toBeTruthy();
    fireEvent.click(screen.getByRole("button", { name: t.copyCode }));
    await screen.findByRole("button", { name: t.copied });
    expect(screen.getByRole("status").textContent).toBe(t.copied);
    fireEvent.click(screen.getByRole("button", { name: t.emailCode }));
    expect(state.send).toHaveBeenCalledWith({
      invitationId: invitation.invitationId,
      proof: invitation.proof,
    });
    fireEvent.click(screen.getByRole("button", { name: t.close }));
    expect(screen.queryByRole("dialog")).toBeNull();
    expect(
      screen.getByRole("link", { name: t.continueSignup }).getAttribute("href"),
    ).toBe("/register-account?invitation=receipt123&code=AB3D7");
    await waitFor(() => expect(document.activeElement).toBe(backupTrigger));
    fireEvent.click(backupTrigger);
    expect(screen.getByText(invitation.code)).toBeTruthy();
  },
);

it("keeps the backup code modal after failed email and prevents closing or leaving during a pending write", async () => {
  let resolveRemember!: () => void;
  state.remember.mockImplementationOnce(
    () =>
      new Promise<void>((resolve) => {
        resolveRemember = resolve;
      }),
  );
  const { rerender } = render(view());
  fireEvent.click(
    screen.getByRole("button", { name: en.accountInvitation.backupCodeHelp }),
  );
  await act(async () => {
    resolveRemember();
  });
  await screen.findByRole("link", {
    name: en.accountInvitation.continueSignup,
  });
  state.pending = true;
  rerender(view());
  expect(
    screen.queryByRole("link", { name: en.accountInvitation.continueSignup }),
  ).toBeNull();
  const dialog = screen.getByRole("dialog");
  fireEvent(dialog, new Event("cancel", { cancelable: true }));
  expect(screen.getByRole("dialog")).toBeTruthy();
  state.pending = false;
  state.error = { message: "SIGNUP_MAIL_FAILED" };
  rerender(view());
  expect(screen.getByRole("alert")).toBeTruthy();
  expect(screen.getByText(invitation.code)).toBeTruthy();
  expect(
    screen.getByRole("link", { name: en.accountInvitation.continueSignup }),
  ).toBeTruthy();
  expect(state.replace).not.toHaveBeenCalled();
});

it("auto-opens the backup code modal with manual-verification recovery when the browser handoff fails", async () => {
  state.remember.mockRejectedValueOnce(Error("offline"));
  render(view());
  await waitFor(() =>
    expect(screen.getByRole("status").textContent).toBe(
      en.accountInvitation.handoffRecovery,
    ),
  );
  expect(
    screen.getByRole("dialog", { name: en.accountInvitation.pageTitle }),
  ).toBeTruthy();
  expect(screen.getByText(invitation.code)).toBeTruthy();
  expect(
    screen.getByRole("link", { name: en.accountInvitation.continueSignup }),
  ).toBeTruthy();
  expect(state.replace).not.toHaveBeenCalled();
});

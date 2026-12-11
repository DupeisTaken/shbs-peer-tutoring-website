/** @vitest-environment jsdom */
import {
  act,
  cleanup,
  fireEvent,
  render,
  screen,
  waitFor,
} from "@testing-library/react";
import { QueryClientProvider, type QueryClient } from "@tanstack/react-query";
import { NextIntlClientProvider } from "next-intl";
import { afterEach, beforeEach, expect, it, vi } from "vitest";
import en from "../../../messages/en.json";
import type { CaptchaPublicConfig } from "~/lib/captcha";
import { createTestQueryClient } from "~/test/query-client";
import { SurveyResend } from "./survey-resend";

type CaptchaSettings = {
  enabled: boolean;
  version: number;
  config: CaptchaPublicConfig | null;
};

type VerifyCallback = (
  proof: string,
) => Promise<{ captchaResult: boolean; bizResult: boolean }>;

const state = vi.hoisted(() => ({
  client: null as QueryClient | null,
  captchaPublic: vi.fn<() => Promise<CaptchaSettings>>(),
  verifyCaptcha:
    vi.fn<
      (input: {
        action: string;
        email: string;
        proof: string;
      }) => Promise<{ grant: string | null }>
    >(),
  resendSurvey:
    vi.fn<
      (input: {
        email: string;
        captchaGrant?: string;
      }) => Promise<{ emailSent: boolean }>
    >(),
}));

vi.mock("~/trpc/react", async () => {
  const { useMutation, useQuery } = await import("@tanstack/react-query");
  return {
    api: {
      program: {
        captchaPublic: {
          useQuery: (_input: unknown, options?: object) =>
            useQuery({
              queryKey: [["program", "captchaPublic"]],
              queryFn: () => state.captchaPublic(),
              ...options,
            }),
        },
        verifySignupCaptcha: {
          useMutation: (options?: object) =>
            useMutation({
              mutationFn: (input: {
                action: string;
                email: string;
                proof: string;
              }) => state.verifyCaptcha(input),
              ...options,
            }),
        },
      },
      tutee: {
        resendSurvey: {
          useMutation: (options?: object) =>
            useMutation({
              mutationFn: (input: { email: string; captchaGrant?: string }) =>
                state.resendSurvey(input),
              ...options,
            }),
        },
      },
    },
  };
});

const captchaConfig: CaptchaPublicConfig = {
  provider: "aliyun-v2",
  region: "cn",
  prefix: "test-prefix",
  scenes: { tutee: "scene-tutee", viewer: "scene-viewer" },
};

const defer = <T,>() => {
  let resolve!: (value: T) => void;
  let reject!: (error: Error) => void;
  const promise = new Promise<T>((res, rej) => {
    resolve = res;
    reject = rej;
  });
  return { promise, resolve, reject };
};

function mount(initialEmail?: string) {
  state.client = createTestQueryClient({
    defaultOptions: {
      queries: { retry: false, refetchOnWindowFocus: false },
      mutations: { retry: false },
    },
  });
  return render(
    <QueryClientProvider client={state.client}>
      <NextIntlClientProvider locale="en" messages={en} timeZone="UTC">
        <SurveyResend initialEmail={initialEmail} />
      </NextIntlClientProvider>
    </QueryClientProvider>,
  );
}

beforeEach(() => {
  state.captchaPublic.mockReset().mockResolvedValue({
    enabled: false,
    version: 1,
    config: null,
  });
  state.verifyCaptcha
    .mockReset()
    .mockResolvedValue({ grant: "a".repeat(64) });
  state.resendSurvey.mockReset().mockResolvedValue({ emailSent: true });
});

afterEach(() => {
  cleanup();
  state.client?.clear();
  delete window.initAliyunCaptcha;
  delete window.AliyunCaptchaConfig;
});

it("prefills initialEmail and submits directly when CAPTCHA is disabled, reporting sent vs mail-failed states", async () => {
  mount("learner@example.test");
  const emailInput = screen.getByLabelText<HTMLInputElement>(
    en.survey.emailLabel,
  );
  expect(emailInput.value).toBe("learner@example.test");

  fireEvent.click(screen.getByRole("button", { name: en.survey.resend }));

  await waitFor(() =>
    expect(state.resendSurvey).toHaveBeenCalledWith({
      email: "learner@example.test",
      captchaGrant: undefined,
    }),
  );
  expect(await screen.findByRole("status")).toBeTruthy();
  expect(screen.getByText(en.survey.resent)).toBeTruthy();

  // When email delivery reports false, show mailFailed without losing the email draft.
  state.resendSurvey.mockResolvedValueOnce({ emailSent: false });
  fireEvent.click(screen.getByRole("button", { name: en.survey.resend }));
  expect(await screen.findByText(en.survey.mailFailed)).toBeTruthy();
  expect(emailInput.value).toBe("learner@example.test");
});

it("gates submission behind CAPTCHA verification when enabled and forwards the one-use grant", async () => {
  state.captchaPublic.mockResolvedValue({
    enabled: true,
    version: 2,
    config: captchaConfig,
  });

  let verifyCb: VerifyCallback | undefined;
  let capturedScene = "";
  const destroy = vi.fn();
  window.initAliyunCaptcha = vi.fn(
    (options: {
      SceneId: string;
      captchaVerifyCallback: VerifyCallback;
      getInstance: (instance: { destroy: () => void }) => void;
    }) => {
      capturedScene = options.SceneId;
      verifyCb = options.captchaVerifyCallback;
      options.getInstance({ destroy });
    },
  );

  mount("Student@Example.Test");
  const submitBtn = screen.getByRole<HTMLButtonElement>("button", {
    name: en.survey.resend,
  });
  fireEvent.click(submitBtn);

  expect(
    await screen.findByRole("region", { name: en.captcha.title }),
  ).toBeTruthy();
  expect(submitBtn.disabled).toBe(true);
  expect(state.resendSurvey).not.toHaveBeenCalled();

  await waitFor(() => expect(verifyCb).toBeDefined());
  expect(capturedScene).toBe("scene-tutee");

  const grant = "b".repeat(64);
  state.verifyCaptcha.mockResolvedValueOnce({ grant });
  let outcome: { captchaResult: boolean; bizResult: boolean } | undefined;
  await act(async () => {
    outcome = await verifyCb?.("aliyun-proof-token");
  });

  expect(outcome).toEqual({ captchaResult: true, bizResult: true });
  expect(state.verifyCaptcha).toHaveBeenCalledWith({
    action: "tutee.resend",
    email: "student@example.test",
    proof: "aliyun-proof-token",
  });
  expect(state.resendSurvey).toHaveBeenCalledWith({
    email: "Student@Example.Test",
    captchaGrant: grant,
  });
  expect(await screen.findByText(en.survey.resent)).toBeTruthy();
  expect(screen.queryByRole("region", { name: en.captcha.title })).toBeNull();
  expect(destroy).toHaveBeenCalled();
});

it("cancels an open CAPTCHA challenge and invalidates it if the email address changes", async () => {
  state.captchaPublic.mockResolvedValue({
    enabled: true,
    version: 1,
    config: captchaConfig,
  });
  window.initAliyunCaptcha = vi.fn();

  mount("first@example.test");
  fireEvent.click(screen.getByRole("button", { name: en.survey.resend }));
  expect(
    await screen.findByRole("region", { name: en.captcha.title }),
  ).toBeTruthy();

  // Explicit cancel removes the panel without sending.
  fireEvent.click(screen.getByRole("button", { name: en.captcha.cancel }));
  expect(screen.queryByRole("region", { name: en.captcha.title })).toBeNull();
  expect(state.resendSurvey).not.toHaveBeenCalled();

  // Reopen, then edit email -> challenge is invalidated automatically.
  fireEvent.click(screen.getByRole("button", { name: en.survey.resend }));
  expect(
    await screen.findByRole("region", { name: en.captcha.title }),
  ).toBeTruthy();
  fireEvent.change(screen.getByLabelText(en.survey.emailLabel), {
    target: { value: "second@example.test" },
  });
  await waitFor(() =>
    expect(screen.queryByRole("region", { name: en.captcha.title })).toBeNull(),
  );
  expect(state.resendSurvey).not.toHaveBeenCalled();
});

it("surfaces translated CAPTCHA and signup retry errors and disables submit while pending", async () => {
  // 1. CAPTCHA config fetch failure surfaces unavailable error without calling resendSurvey.
  state.captchaPublic.mockRejectedValue(new Error("Config down"));
  mount("learner@example.test");
  fireEvent.click(screen.getByRole("button", { name: en.survey.resend }));
  expect(await screen.findByText(en.captcha.unavailable)).toBeTruthy();
  expect(state.resendSurvey).not.toHaveBeenCalled();

  // 2. Mutation rejecting with CAPTCHA_REJECTED renders translated CAPTCHA message.
  state.captchaPublic.mockResolvedValue({
    enabled: false,
    version: 1,
    config: null,
  });
  state.resendSurvey.mockRejectedValueOnce(new Error("CAPTCHA_REJECTED"));
  fireEvent.click(screen.getByRole("button", { name: en.survey.resend }));
  expect(
    (await screen.findAllByText(en.captcha.rejected)).length,
  ).toBeGreaterThan(0);

  // 3. Mutation rejecting with SIGNUP_RETRY renders retry cooldown guidance.
  state.resendSurvey.mockRejectedValueOnce(
    Object.assign(new Error("SIGNUP_RETRY"), {
      data: { retryAfterSeconds: 45 },
    }),
  );
  fireEvent.click(screen.getByRole("button", { name: en.survey.resend }));
  expect(
    (
      await screen.findAllByText(
        "Please wait 45 seconds and try again. Your answers are saved.",
      )
    ).length,
  ).toBeGreaterThan(0);

  // 4. In-flight mutation disables the submit button until settled.
  const inflight = defer<{ emailSent: boolean }>();
  state.resendSurvey.mockReturnValueOnce(inflight.promise);
  const submitBtn = screen.getByRole<HTMLButtonElement>("button", {
    name: en.survey.resend,
  });
  fireEvent.click(submitBtn);
  await waitFor(() => expect(submitBtn.disabled).toBe(true));
  await act(async () => {
    inflight.resolve({ emailSent: true });
  });
  await waitFor(() => expect(submitBtn.disabled).toBe(false));
});

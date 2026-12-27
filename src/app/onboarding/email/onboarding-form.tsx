"use client";

import { useActionState } from "react";
import { useTranslations } from "next-intl";
import { StatusToast } from "~/app/_components/ui/top-toast";
import { isNextRedirectError } from "~/lib/client-server-action";
import { completeOnboardingAction } from "./actions";

type ActionResult = Awaited<ReturnType<typeof completeOnboardingAction>>;
type ClientActionResult =
  | ActionResult
  | { sent: false; clientNetworkError: true };
type TrackedResult = { seq: number; result: ClientActionResult };

export function OnboardingForm({ defaultEmail }: { defaultEmail: string }) {
  const t = useTranslations();
  const [tracked, formAction, pending] = useActionState<
    TrackedResult | undefined,
    FormData
  >(async (previous, formData) => {
    const prevServerResult =
      previous?.result && "clientNetworkError" in previous.result
        ? undefined
        : previous?.result;
    try {
      const result = await completeOnboardingAction(prevServerResult, formData);
      return { seq: (previous?.seq ?? 0) + 1, result };
    } catch (error) {
      if (isNextRedirectError(error)) throw error;
      return {
        seq: (previous?.seq ?? 0) + 1,
        result: { sent: false, clientNetworkError: true },
      };
    }
  }, undefined);
  const state = tracked?.result;
  return (
    <form
      action={formAction}
      onSubmit={(event) => {
        if (pending) event.preventDefault();
      }}
      className="flex w-full flex-col gap-4"
    >
      <p className="text-sm text-slate-700">{t("auth.onboarding.proofRequired")}</p>
      <label className="space-y-1">
        <span className="label">{t("auth.onboarding.fields.email")}</span>
        <input type="email" readOnly value={defaultEmail} autoComplete="email" className="input" />
      </label>
      {state && tracked && (
        <StatusToast
          key={tracked.seq}
          tone={state.sent ? "success" : "error"}
          announcement={state.sent ? "status" : "alert"}
        >
          {state.sent
            ? t("auth.onboarding.linkSent")
            : "clientNetworkError" in state
              ? t("errorRecovery.network")
              : state.reason === "rate_limited"
                ? t("auth.onboarding.rateLimited", {
                    seconds: state.retryAfterSeconds ?? 60,
                  })
                : t("auth.onboarding.linkFailed")}
        </StatusToast>
      )}
      <button type="submit" disabled={pending} className="btn-primary mt-1 w-full">
        {pending ? t("account.password.sending") : t("auth.onboarding.sendLink")}
      </button>
    </form>
  );
}

"use client";
import { useDialogPending } from "./ui/modal";
import { Button } from "./ui/button";
import { InlineNotice } from "./ui/patterns";
import { StatusToast } from "./ui/top-toast";
import { FieldRequirement } from "./field-requirement";
import {
  ReviewCountdown,
  ReviewDelayLabel,
  useReviewDelay,
} from "./use-review-delay";
import { INTERVENTION_REVIEW_DELAY_MS } from "~/lib/confirmation-timing";

import { useRef, useState } from "react";
import { useRouter } from "next/navigation";
import { useTranslations } from "next-intl";
import { api } from "~/trpc/react";
import {
  membershipSchema,
  type AccountMembership,
} from "~/lib/account-membership";

/** The same complete badge draft serves staff editing and self-service requests.
 * Neither optimistic state nor a queued request is treated as a permission grant. */
export function MembershipEditor({
  userId,
  initial,
  isHead = false,
  canApply = isHead,
  selfService = false,
  id,
}: {
  userId: string;
  initial: AccountMembership;
  isHead?: boolean;
  canApply?: boolean;
  selfService?: boolean;
  id?: string;
}) {
  const t = useTranslations("membership");
  const labels = useTranslations("admin.users.roles");
  const actionReview = useTranslations("actionReview");
  const [value, setValue] = useState(initial);
  const [password, setPassword] = useState("");
  const [reason, setReason] = useState("");
  const [outcome, setOutcome] = useState<string | null>(null);
  const [transfer, setTransfer] = useState(false);
  // A click claims this editor before mutation.isPending reaches the next render.
  const submitting = useRef(false);
  const settled = () => {
    submitting.current = false;
  };
  const utils = api.useUtils();
  const router = useRouter();
  const refresh = async () => {
    await Promise.all([
      utils.admin.accounts.invalidate(),
      utils.account.me.invalidate(),
    ]);
    setPassword("");
    setReason("");
    setOutcome(t("saved"));
    router.refresh();
  };
  const save = api.admin.setMemberships.useMutation({
    onSettled: settled,
    onSuccess: refresh,
    onError: (error) => {
      if (error.data?.approvalId) setOutcome(t("requested"));
    },
  });
  const request = api.account.requestMemberships.useMutation({
    onSuccess: () => setOutcome(t("requested")),
    onSettled: settled,
  });
  const makeHead = api.admin.transferHead.useMutation({
    onSuccess: refresh,
    onSettled: settled,
  });
  const parsed = membershipSchema.safeParse(value);
  // Confirmation is still cancellable; only actual owned writes register upward.
  const pending = useDialogPending(
    save.isPending || request.isPending || makeHead.isPending,
  );
  const error =
    (save.error?.data?.approvalId ? null : save.error) ??
    request.error ??
    makeHead.error;
  return (
    <section
      id={id}
      className={
        selfService
          ? "card scroll-mt-24 space-y-4 p-4 sm:p-5"
          : "warning-surface mt-5 space-y-4 rounded-lg border p-4"
      }
    >
      <div>
        <h3 className="section-title">{t("title")}</h3>
        <p className="muted mt-1 text-sm">
          {t(canApply && !selfService ? "headHelp" : "requestHelp")}
        </p>
      </div>
      {!selfService && (
        <InlineNotice tone="warning">
          {t("staffOverrideNotice")}
        </InlineNotice>
      )}
      <label className="block space-y-1">
        <span className="label">{t("rank")}</span>
        <select
          className="select min-h-11 w-full sm:max-w-xs lg:min-h-10"
          value={value.rank}
          disabled={selfService || !canApply || initial.rank === "HEAD" || pending}
          onChange={(event) =>
            setValue({
              ...value,
              rank: event.target.value as AccountMembership["rank"],
            })
          }
        >
          <option value="NONE">{t("none")}</option>
          {(
            [
              "COORDINATOR",
              "ADMIN",
              ...(initial.rank === "HEAD" ? ["HEAD"] : []),
            ] as const
          ).map((rank) => (
            <option key={rank} value={rank}>
              {labels(rank)}
            </option>
          ))}
        </select>
      </label>
      <div className="flex flex-wrap gap-2">
        {(["tutor", "tutee", "viewer", "translator", "crew"] as const).map(
          (key) => (
            <label
              key={key}
              className="has-[:checked]:border-accent-300 has-[:checked]:bg-accent-50/50 inline-flex min-h-11 cursor-pointer items-center gap-2 rounded-lg border border-slate-200 bg-white px-3.5 py-2 text-sm transition-colors hover:border-slate-300 hover:bg-slate-50 lg:min-h-9 lg:py-1.5"
            >
              <input
                type="checkbox"
                className="accent-accent-600 h-4 w-4 shrink-0"
                checked={value[key]}
                disabled={pending}
                onChange={(event) =>
                  setValue({ ...value, [key]: event.target.checked })
                }
              />
              <span>{t(key)}</span>
            </label>
          ),
        )}
      </div>
      <p className="muted text-xs">{t("policyHelp")}</p>
      {!parsed.success && (
        <p role="alert" className="text-sm text-red-600">
          {t("viewerExclusive")}
        </p>
      )}
      {!selfService && (
        <label className="block">
          <span className="label">
            {actionReview("reasonLabel")}
            <FieldRequirement state="optional" />
          </span>
          <textarea
            className="textarea w-full"
            rows={2}
            maxLength={1000}
            placeholder={actionReview("reasonPlaceholder")}
            disabled={pending}
            value={reason}
            onChange={(event) => setReason(event.target.value)}
          />
        </label>
      )}
      {canApply && !selfService && (
        <label className="block">
          <span className="label">{t("password")}</span>
          <input
            className="input min-h-11 w-full lg:min-h-10"
            type="password"
            autoComplete="current-password"
            disabled={pending}
            value={password}
            onChange={(event) => setPassword(event.target.value)}
          />
        </label>
      )}
      <div className="flex flex-wrap gap-2">
        <button
          type="button"
          className="btn-primary min-h-11 lg:min-h-10"
          disabled={
            pending || !parsed.success || (canApply && !selfService && !password)
          }
          onClick={() => {
            if (
              pending ||
              submitting.current ||
              !parsed.success ||
              (canApply && !selfService && !password)
            )
              return;
            submitting.current = true;
            setOutcome(null);
            if (selfService) request.mutate(value);
            else {
              const trimmedReason = reason.trim();
              save.mutate({
                userId,
                membership: value,
                ...(canApply ? { confirmPassword: password } : {}),
                ...(trimmedReason ? { reason: trimmedReason } : {}),
              });
            }
          }}
        >
          {t(canApply && !selfService ? "save" : "request")}
        </button>
        {isHead &&
          !selfService &&
          (initial.rank === "ADMIN" || initial.rank === "COORDINATOR") && (
            <button
              type="button"
              className="btn-secondary min-h-11 lg:min-h-10"
              disabled={pending}
              onClick={() => {
                if (!pending && !submitting.current) setTransfer(!transfer);
              }}
            >
              {t("makeHead")}
            </button>
          )}
      </div>
      {transfer && (
        <TransferHeadConfirmation
          pending={pending}
          hasPassword={Boolean(password)}
          onConfirm={() => {
            if (
              pending ||
              submitting.current ||
              !password ||
              !isHead ||
              selfService ||
              !transfer
            )
              return;
            submitting.current = true;
            setOutcome(null);
            makeHead.mutate({ userId, confirmPassword: password });
          }}
        />
      )}
      {outcome && (
        <StatusToast
          tone={outcome === t("requested") ? "warning" : "success"}
          announcement="status"
          onDismiss={() => setOutcome(null)}
        >
          {outcome}
        </StatusToast>
      )}
      {error && (
        <StatusToast
          tone="error"
          announcement="alert"
          onDismiss={() => {
            save.reset?.();
            request.reset?.();
            makeHead.reset?.();
          }}
        >
          {error.message}
        </StatusToast>
      )}
    </section>
  );
}

function TransferHeadConfirmation({
  pending,
  hasPassword,
  onConfirm,
}: {
  pending: boolean;
  hasPassword: boolean;
  onConfirm: () => void;
}) {
  const t = useTranslations("membership");
  const delay = useReviewDelay(INTERVENTION_REVIEW_DELAY_MS);
  return (
    <div data-tone="warning" className="card warning-surface space-y-3 p-4">
      <p className="text-sm">{t("transferHelp")}</p>
      <div>
        <ReviewCountdown id={delay.descriptionId} remaining={delay.remaining} />
        <Button
          variant="danger"
          disabled={pending || !hasPassword || delay.remaining > 0}
          aria-describedby={
            delay.remaining > 0 ? delay.descriptionId : undefined
          }
          onClick={() => {
            if (delay.ready()) onConfirm();
          }}
        >
          <ReviewDelayLabel remaining={delay.remaining}>
            {t("confirmTransfer")}
          </ReviewDelayLabel>
        </Button>
      </div>
    </div>
  );
}

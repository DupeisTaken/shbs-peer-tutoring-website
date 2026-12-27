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
import { useSafeLocale } from "./use-safe-locale";
import { INTERVENTION_REVIEW_DELAY_MS } from "~/lib/confirmation-timing";
import {
  localizeAccountErrorOrFallback,
  localizeClientError,
} from "~/lib/account-error-message";
import { formatClientError } from "~/lib/client-error-message";
import { settleRefreshes } from "~/lib/settle-refreshes";
import { invalidateAndReport } from "~/lib/invalidate-refresh";

import { useRef, useState } from "react";
import { useRouter } from "next/navigation";
import { useTranslations } from "next-intl";
import { api } from "~/trpc/react";
import {
  accountMembership,
  membershipSchema,
  type AccountMembership,
} from "~/lib/account-membership";

function membershipsEqual(a: AccountMembership, b: AccountMembership) {
  return (
    a.rank === b.rank &&
    a.viewer === b.viewer &&
    a.tutor === b.tutor &&
    a.tutee === b.tutee &&
    a.translator === b.translator &&
    a.crew === b.crew
  );
}

/** The same complete badge draft serves staff editing and self-service requests.
 * Neither optimistic state nor a queued request is treated as a permission grant. */
export function MembershipEditor({
  userId,
  initial,
  profileVersion,
  isHead = false,
  canApply = isHead,
  selfService = false,
  id,
}: {
  userId: string;
  initial: AccountMembership;
  profileVersion?: number;
  isHead?: boolean;
  canApply?: boolean;
  selfService?: boolean;
  id?: string;
}) {
  const t = useTranslations("membership");
  const labels = useTranslations("admin.users.roles");
  const actionReview = useTranslations("actionReview");
  const accountProfile = useTranslations("accountProfile");
  const academics = useTranslations("academics");
  const common = useTranslations("uiPatterns");
  const errorRecovery = useTranslations("errorRecovery");
  const locale = useSafeLocale();
  const recoveryText = (key: string) =>
    errorRecovery(key.replace(/^errorRecovery\./, ""));
  const [baseline, setBaseline] = useState<{
    version: number | undefined;
    value: AccountMembership;
  }>(() => ({ version: profileVersion, value: initial }));
  const [draft, setDraft] = useState<AccountMembership | null>(null);
  const [password, setPassword] = useState("");
  const [reason, setReason] = useState("");
  const [outcome, setOutcome] = useState<string | null>(null);
  const [transfer, setTransfer] = useState(false);
  const [needsRefresh, setNeedsRefresh] = useState(false);
  const [refreshFailed, setRefreshFailed] = useState(false);
  const [reloading, setReloading] = useState(false);
  const [reloadError, setReloadError] = useState<string | null>(null);
  const [stalePreSaveInitial, setStalePreSaveInitial] =
    useState<AccountMembership | null>(null);
  // A click claims this editor before mutation.isPending reaches the next render.
  const submitting = useRef(false);
  const reloadPending = useRef(false);
  const committed = useRef(false);
  const lastCommittedValue = useRef<AccountMembership>(initial);
  const lastPreSaveInitial = useRef<AccountMembership>(initial);
  const settled = () => {
    submitting.current = false;
  };
  const utils = api.useUtils();
  const router = useRouter();
  const refreshMembership = async (
    afterSave: boolean,
    committedValue?: AccountMembership,
  ) => {
    if (reloadPending.current) return false;
    reloadPending.current = true;
    setReloading(true);
    setReloadError(null);
    try {
      if (afterSave) {
        const invalidations: Array<() => Promise<void>> = [];
        if (typeof utils.admin?.accounts?.invalidate === "function") {
          invalidations.push(() => invalidateAndReport(utils.admin.accounts));
        }
        if (typeof utils.account?.me?.invalidate === "function") {
          invalidations.push(() => invalidateAndReport(utils.account.me));
        }
        if (invalidations.length > 0) {
          await settleRefreshes(invalidations);
        }
      }
      let adopted = false;
      if (typeof utils.admin?.accounts?.fetch === "function") {
        const accounts = await utils.admin.accounts.fetch(undefined, {
          staleTime: 0,
        });
        if (accounts && Array.isArray(accounts.rows)) {
          const latest = accounts.rows.find((row) => row.userId === userId);
          if (latest?.profileVersion == null) {
            throw new Error(common("loadFailed"));
          }
          const latestValue =
            latest.role !== undefined
              ? accountMembership(latest)
              : (committedValue ?? baseline.value);
          setBaseline({ version: latest.profileVersion, value: latestValue });
          setDraft(null);
          setStalePreSaveInitial(
            !membershipsEqual(lastPreSaveInitial.current, latestValue)
              ? lastPreSaveInitial.current
              : null,
          );
          adopted = true;
        }
      }
      if (!adopted) {
        if (!afterSave) {
          throw new Error(common("loadFailed"));
        }
        if (committedValue) {
          setBaseline((current) => ({
            version: current.version,
            value: committedValue,
          }));
          setDraft(null);
          setStalePreSaveInitial(
            !membershipsEqual(lastPreSaveInitial.current, committedValue)
              ? lastPreSaveInitial.current
              : null,
          );
        }
      }
      setTransfer(false);
      setRefreshFailed(false);
      setNeedsRefresh(false);
      committed.current = false;
      if (afterSave) {
        setPassword("");
        setReason("");
        setOutcome(t("saved"));
        router.refresh();
      }
      return true;
    } catch (err) {
      const code = (err as { data?: { code?: string } } | null)?.data?.code;
      // Self-demotion revokes admin.accounts read access after commit; refresh route shell without trapping in retry.
      if (afterSave && (code === "FORBIDDEN" || code === "UNAUTHORIZED")) {
        setRefreshFailed(false);
        router.refresh();
        return false;
      }
      if (afterSave) setRefreshFailed(true);
      setReloadError(
        err instanceof Error ? err.message : common("loadFailed"),
      );
      return false;
    } finally {
      reloadPending.current = false;
      setReloading(false);
    }
  };
  const save = api.admin.setMemberships.useMutation({
    onSettled: settled,
    onSuccess: async (_data, variables) => {
      committed.current = true;
      lastCommittedValue.current = variables.membership;
      setNeedsRefresh(true);
      setPassword("");
      setReason("");
      setTransfer(false);
      setOutcome(t("saved"));
      await refreshMembership(true, variables.membership);
    },
    onError: (error) => {
      if (error.data?.approvalId) setOutcome(t("requested"));
    },
  });
  const request = api.account.requestMemberships.useMutation({
    onSuccess: () => setOutcome(t("requested")),
    onSettled: settled,
  });
  const makeHead = api.admin.transferHead.useMutation({
    onSuccess: async () => {
      committed.current = true;
      const next = { ...baseline.value, rank: "HEAD" as const };
      lastCommittedValue.current = next;
      setNeedsRefresh(true);
      setPassword("");
      setReason("");
      setTransfer(false);
      setOutcome(t("saved"));
      await refreshMembership(true, next);
    },
    onSettled: settled,
  });
  const value = draft ?? baseline.value;
  const isClean =
    (draft === null || membershipsEqual(draft, baseline.value)) &&
    reason === "" &&
    password === "" &&
    !transfer;
  const canAdopt =
    !save.error &&
    !request.error &&
    !makeHead.error &&
    !needsRefresh &&
    !save.isPending &&
    !request.isPending &&
    !makeHead.isPending &&
    !reloading;
  const incomingVersionNewer =
    profileVersion !== undefined &&
    (baseline.version === undefined || profileVersion > baseline.version);
  const isStalePreSaveProp =
    stalePreSaveInitial !== null &&
    membershipsEqual(initial, stalePreSaveInitial);
  if (stalePreSaveInitial !== null && !isStalePreSaveProp) {
    setStalePreSaveInitial(null);
  }
  const incomingSameVersionChanged =
    !isStalePreSaveProp &&
    ((profileVersion === undefined && baseline.version === undefined) ||
      profileVersion === baseline.version) &&
    !membershipsEqual(initial, baseline.value);
  if (
    canAdopt &&
    isClean &&
    (incomingVersionNewer || incomingSameVersionChanged)
  ) {
    setBaseline({ version: profileVersion, value: initial });
    if (draft !== null) setDraft(null);
    if (stalePreSaveInitial !== null) setStalePreSaveInitial(null);
  }
  const setValue = (next: AccountMembership) => {
    setDraft(next);
  };
  const parsed = membershipSchema.safeParse(value);
  // Confirmation is still cancellable; only actual owned writes register upward.
  const pending = useDialogPending(
    save.isPending || request.isPending || makeHead.isPending,
  );
  const controlsBusy = pending || reloading;
  const locked = controlsBusy || needsRefresh;
  const error =
    (save.error?.data?.approvalId ? null : save.error) ??
    request.error ??
    makeHead.error;
  const isConflict =
    !selfService &&
    !save.error?.data?.approvalId &&
    save.error?.data?.code === "CONFLICT";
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
          disabled={
            selfService || !canApply || baseline.value.rank === "HEAD" || locked
          }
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
              ...(baseline.value.rank === "HEAD" ? ["HEAD"] : []),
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
                disabled={locked}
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
            disabled={locked}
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
            disabled={locked}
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
            locked || !parsed.success || (canApply && !selfService && !password)
          }
          onClick={() => {
            if (
              locked ||
              submitting.current ||
              reloadPending.current ||
              committed.current ||
              !parsed.success ||
              (canApply && !selfService && !password)
            )
              return;
            submitting.current = true;
            lastPreSaveInitial.current = initial;
            setOutcome(null);
            if (selfService) request.mutate(value);
            else {
              const trimmedReason = reason.trim();
              save.mutate({
                userId,
                membership: value,
                ...(canApply ? { confirmPassword: password } : {}),
                ...(trimmedReason ? { reason: trimmedReason } : {}),
                ...(baseline.version !== undefined
                  ? { expectedProfileVersion: baseline.version }
                  : {}),
              });
            }
          }}
        >
          {t(canApply && !selfService ? "save" : "request")}
        </button>
        {isHead &&
          !selfService &&
          (baseline.value.rank === "ADMIN" ||
            baseline.value.rank === "COORDINATOR") && (
            <button
              type="button"
              className="btn-secondary min-h-11 lg:min-h-10"
              disabled={locked}
              onClick={() => {
                if (!locked && !submitting.current) setTransfer(!transfer);
              }}
            >
              {t("makeHead")}
            </button>
          )}
        {isConflict && (
          <button
            type="button"
            className="btn-secondary min-h-11 lg:min-h-10"
            disabled={controlsBusy}
            onClick={async () => {
              if (
                controlsBusy ||
                submitting.current ||
                reloadPending.current ||
                committed.current
              )
                return;
              lastPreSaveInitial.current = initial;
              const succeeded = await refreshMembership(false, value);
              if (succeeded) {
                save.reset?.();
                makeHead.reset?.();
              }
            }}
          >
            {academics("reload")}
          </button>
        )}
      </div>
      {transfer && (
        <TransferHeadConfirmation
          pending={locked}
          hasPassword={Boolean(password)}
          onConfirm={() => {
            if (
              locked ||
              submitting.current ||
              reloadPending.current ||
              committed.current ||
              !password ||
              !isHead ||
              selfService ||
              !transfer
            )
              return;
            submitting.current = true;
            lastPreSaveInitial.current = initial;
            setOutcome(null);
            makeHead.mutate({ userId, confirmPassword: password });
          }}
        />
      )}
      {refreshFailed && (
        <div className="space-y-3">
          <InlineNotice
            tone="warning"
            announcement="alert"
            action={
              <Button
                type="button"
                disabled={controlsBusy}
                onClick={() => {
                  if (controlsBusy || submitting.current || reloadPending.current)
                    return;
                  void refreshMembership(true, lastCommittedValue.current).then(
                    (succeeded) => {
                      if (succeeded) {
                        save.reset?.();
                        makeHead.reset?.();
                      }
                    },
                  );
                }}
              >
                {accountProfile("retryRefresh")}
              </Button>
            }
          >
            {accountProfile("sectionRefreshFailed")}
          </InlineNotice>
        </div>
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
          autoDismiss={!isConflict}
          onDismiss={
            isConflict
              ? undefined
              : () => {
                  save.reset?.();
                  request.reset?.();
                  makeHead.reset?.();
                }
          }
        >
          {localizeClientError(
            error,
            locale,
            formatClientError(error, recoveryText),
          )}
        </StatusToast>
      )}
      {reloadError && !refreshFailed && (
        <StatusToast
          tone="error"
          announcement="alert"
          onDismiss={() => setReloadError(null)}
        >
          {reloadError === common("loadFailed")
            ? reloadError
            : localizeAccountErrorOrFallback(
                reloadError,
                locale,
                formatClientError({ message: reloadError }, recoveryText),
              )}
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

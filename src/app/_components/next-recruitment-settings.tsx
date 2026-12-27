"use client";

import { useId, useRef, useState } from "react";
import Link from "next/link";
import { useLocale, useTranslations } from "next-intl";
import { api, type RouterOutputs } from "~/trpc/react";
import { parseProgramDateTime, programDateTimeInput } from "~/lib/program-time";
import { programTimeZoneInputLabel } from "~/lib/program-time-zone-label";
import { queuedApprovalId } from "~/lib/approval-outcome";
import type { RecruitmentAudience } from "~/lib/recruitment";
import { sameNextRecruitmentTarget, type NextRecruitmentPreparationEvidence } from "~/lib/next-recruitment";
import { localizeAccountErrorOrFallback } from "~/lib/account-error-message";
import { errorRecoveryKey } from "~/lib/client-error-message";
import { InlineNotice, StatePanel } from "./ui/patterns";
import { StatusToast } from "./ui/top-toast";
import { useSafeLocale } from "./use-safe-locale";
import { useSessionAccessDenied } from "./session-view-state";
import { useProgramWriteAdmission } from "./program-write-admission";
import { NextRecruitmentReview } from "./next-recruitment-review";

export type NextRecruitmentSettingsData = RouterOutputs["program"]["nextRecruitment"];

/** Only the affected audience belongs to an editor's optimistic-concurrency scope. */
function editorIdentity(data: NextRecruitmentSettingsData, audience: RecruitmentAudience) {
  return JSON.stringify({ target: data.target, timeZone: data.timeZone, row: data.preparations[audience] });
}

export function NextRecruitmentError({ message }: { message: string }) {
  const t = useTranslations("nextRecruitment");
  const errorRecovery = useTranslations("errorRecovery");
  const locale = useSafeLocale();
  const key = message.startsWith("NEXT_RECRUITMENT_") ? message : null;
  if (key && t.has(`errors.${key}`)) {
    return <>{t(`errors.${key}`)}</>;
  }
  if (
    message === t("invalidTime") ||
    message === t("savedChanged") ||
    message === t("savedReadFailed") ||
    message === t("loadFailed") ||
    message === t("saveFailed")
  ) {
    return <>{message}</>;
  }
  const fallback =
    errorRecoveryKey({ message }) === "errorRecovery.network"
      ? errorRecovery("network")
      : errorRecovery("generic");
  return <>{localizeAccountErrorOrFallback(message, locale, fallback)}</>;
}

/** The page grants entry; the query independently supplies live editing authority. */
export function NextRecruitmentSettings({
  embedded = false,
}: {
  embedded?: boolean;
} = {}) {
  const t = useTranslations("nextRecruitment");
  const query = api.program.nextRecruitment.useQuery();
  const denied = useSessionAccessDenied(query);
  if (denied) return <StatePanel kind="denied" title={t("readOnly")} />;
  if (!query.data)
    return <StatePanel kind={query.error ? "error" : "loading"} title={t(query.error ? "loadFailed" : "loading")} action={query.error && <button type="button" className="btn-secondary" disabled={query.isFetching} onClick={() => void query.refetch()}>{t("retry")}</button>} />;
  return (
    <section className={embedded ? "space-y-3" : "space-y-4"} aria-label={t("title")}>
      <div>
        {embedded ? (
          <h3 className="text-sm font-semibold text-slate-900">
            {t("title")}
          </h3>
        ) : (
          <h2 className="section-title">{t("title")}</h2>
        )}
        <p className="muted mt-0.5 text-xs">
          {t(embedded ? "embeddedHelp" : "help")}
        </p>
      </div>
      {query.error && <InlineNotice tone="error" announcement="alert" action={<button type="button" className="btn-secondary" disabled={query.isFetching} onClick={() => void query.refetch()}>{t("retry")}</button>}>{t("loadFailed")}</InlineNotice>}
      <div className={embedded ? "grid items-start gap-3 lg:grid-cols-2" : "grid items-start gap-4 lg:grid-cols-2"}>
        {(["tutor", "tutee"] as const).map((audience) => <NextRecruitmentEditor key={audience} audience={audience} data={query.data} readFailed={!!query.error} embedded={embedded} />)}
      </div>
    </section>
  );
}

/** Draft, version, target and conversion zone move together only after an explicit
 * reload or a confirmed save. Background cache arrivals never rewrite local work. */
export function NextRecruitmentEditor({ audience, data, readFailed = false, embedded = false }: { audience: RecruitmentAudience; data: NextRecruitmentSettingsData; readFailed?: boolean; embedded?: boolean }) {
  const t = useTranslations("nextRecruitment");
  const approvalText = useTranslations("approvals");
  const locale = useLocale();
  const inputId = useId();
  const utils = api.useUtils();
  const mutation = api.program.prepareNextRecruitment.useMutation();
  const [snapshot, setSnapshot] = useState(data);
  const row = snapshot.preparations[audience];
  const initialInput = (value: NextRecruitmentSettingsData) => {
    const opensAt = value.preparations[audience]?.opensAt;
    return opensAt ? programDateTimeInput(new Date(opensAt), value.timeZone) : "";
  };
  const [opening, setOpening] = useState(() => initialInput(data));
  const [hasOpening, setHasOpening] = useState(!!row?.opensAt);
  const [acknowledgedTarget, setAcknowledgedTarget] = useState(false);
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const [saved, setSaved] = useState(false);
  const [savedTarget, setSavedTarget] = useState("");
  const [approvalId, setApprovalId] = useState<string>();
  const [needsRead, setNeedsRead] = useState(false);
  const [readChanged, setReadChanged] = useState(false);
  const admitted = useRef(false);
  const accepted = useRef<NextRecruitmentPreparationEvidence | null>(null);
  const admission = useProgramWriteAdmission(data.canEdit && !readFailed);
  const dataIdentity = editorIdentity(data, audience);
  const [seenDataIdentity, setSeenDataIdentity] = useState(dataIdentity);
  const changed = dataIdentity !== editorIdentity(snapshot, audience);
  const isClean =
    hasOpening === !!row?.opensAt &&
    opening === initialInput(snapshot) &&
    (!row || row.matchesTarget) &&
    !busy &&
    !needsRead &&
    !readChanged &&
    !error &&
    !approvalId;
  if (!readFailed && dataIdentity !== seenDataIdentity) {
    setSeenDataIdentity(dataIdentity);
    if (changed && isClean) {
      setSnapshot(data);
      setOpening(initialInput(data));
      setHasOpening(!!data.preparations[audience]?.opensAt);
      setAcknowledgedTarget(false);
      if (saved) setSaved(false);
    }
  }
  const staleBinding = !!row && !row.matchesTarget && !acknowledgedTarget;
  const blocked = !admission.allowed || busy || needsRead || changed || staleBinding || !!approvalId;

  const adopt = (fresh: NextRecruitmentSettingsData) => {
    setSnapshot(fresh);
    setOpening(initialInput(fresh));
    setHasOpening(!!fresh.preparations[audience]?.opensAt);
    setAcknowledgedTarget(true);
    setNeedsRead(false);
    setReadChanged(false);
    accepted.current = null;
  };
  const freshRead = async () => {
    // staleTime does not bypass an older in-flight request. Cancel its query
    // lifetime first so a pre-write response cannot fulfill this read boundary.
    await utils.program.nextRecruitment.cancel();
    return utils.program.nextRecruitment.fetch(undefined, { staleTime: 0 });
  };
  const synchronize = (fresh: NextRecruitmentSettingsData, allowReplacement: boolean) => {
    const receipt = accepted.current;
    if (receipt) {
      const latestRow = fresh.preparations[audience];
      const receiptPresent = latestRow?.version === receipt.version &&
        sameNextRecruitmentTarget(latestRow.target, receipt.target) &&
        latestRow.timeZone === receipt.timeZone &&
        (latestRow.opensAt?.getTime() ?? null) === (receipt.opensAt?.getTime() ?? null);
      const exact = receiptPresent && sameNextRecruitmentTarget(fresh.target, receipt.target) && fresh.timeZone === receipt.timeZone;
      // A newer row or a new active source may supersede the accepted write.
      // Only a deliberate Reload adopts it; automatic synchronization keeps the
      // original draft and receipt visible. Older/same-version mismatches fail closed.
      const superseded = receiptPresent || fresh.target.sourceTermId !== receipt.target.sourceTermId ||
        (latestRow !== null && latestRow.version > receipt.version);
      if (!exact && !(allowReplacement && superseded)) {
        setReadChanged(true);
        throw new Error(t("savedChanged"));
      }
    }
    adopt(fresh);
  };
  const reload = async () => {
    if (admitted.current) return;
    admitted.current = true;
    setBusy(true);
    setError(null);
    try {
      if (approvalId) {
        const input = { requestId: approvalId, page: 0 };
        await utils.approval.list.cancel(input);
        const proposal = (await utils.approval.list.fetch(input, { staleTime: 0 })).rows.find((request) => request.id === approvalId);
        if (!proposal) throw new Error(t("loadFailed"));
        // A successful settings read cannot resolve a proposal. Preserve its
        // exact draft and link until the owning approval reports a terminal state.
        if (proposal.state === "PENDING") return;
        if (!["APPROVED", "REJECTED", "CANCELLED"].includes(proposal.state)) throw new Error(t("loadFailed"));
      }
      synchronize(await freshRead(), readChanged);
      setApprovalId(undefined);
      if (!needsRead) setSaved(false);
    } catch (failure) {
      setError(failure instanceof Error ? failure.message : t("loadFailed"));
    } finally {
      admitted.current = false;
      setBusy(false);
    }
  };
  const save = async () => {
    // A ref closes the same-event-turn gap before React disables the fieldset.
    if (!admission.isAllowed() || admitted.current || accepted.current || blocked) return;
    let opensAt: Date | null;
    try {
      opensAt = hasOpening ? parseProgramDateTime(opening, snapshot.timeZone) : null;
    } catch {
      setError(t("invalidTime"));
      return;
    }
    admitted.current = true;
    setBusy(true);
    setError(null);
    setSaved(false);
    try {
      accepted.current = await mutation.mutateAsync({ audience, expectedTarget: snapshot.target, expectedVersion: row?.version ?? 0, expectedTimeZone: snapshot.timeZone, opensAt });
    } catch (failure) {
      const queued = queuedApprovalId(failure);
      if (queued) setApprovalId(queued);
      else setError(failure instanceof Error ? failure.message : t("saveFailed"));
      admitted.current = false;
      setBusy(false);
      return;
    }
    // Acceptance is permanent until a successful read establishes a fresh save
    // boundary. A failed follow-up read must never replay this mutation.
    setSaved(true);
    setSavedTarget(snapshot.nextName);
    setNeedsRead(true);
    try {
      synchronize(await freshRead(), false);
    } catch (failure) {
      setError(failure instanceof Error && failure.message === t("savedChanged") ? failure.message : t("savedReadFailed"));
    } finally {
      admitted.current = false;
      setBusy(false);
    }
  };
  const formatSavedOpening = (value: Date | null | undefined) =>
    value
      ? new Intl.DateTimeFormat(locale, {
          dateStyle: "medium",
          timeStyle: "short",
          timeZone: snapshot.timeZone,
        }).format(new Date(value))
      : t("noRestriction");

  if (embedded) {
    const dest = snapshot.refreshEvidence.destination?.[audience];
    return (
      <section
        className="rounded-lg border border-slate-200 bg-slate-50/50 p-3.5"
        aria-label={t(audience)}
      >
        <form
          className="space-y-2.5"
          onSubmit={(event) => {
            event.preventDefault();
            void save();
          }}
        >
          <div className="flex flex-wrap items-baseline justify-between gap-x-2 gap-y-1">
            <h4 className="text-sm font-semibold text-slate-900">
              {t(audience)}
            </h4>
            <span className={row?.opensAt ? "badge-green" : "badge-slate"}>
              {row ? formatSavedOpening(row.opensAt) : t("notPrepared")}
            </span>
          </div>
          {row && !row.matchesTarget && (
            <p className="text-xs text-amber-800">
              {t("boundElsewhere", {
                year: row.target.destinationSchoolYear,
                quarter: row.target.destinationQuarter,
              })}
            </p>
          )}
          {row && row.timeZone !== snapshot.timeZone && (
            <p className="muted text-xs">
              {t("originalZone", { zone: row.timeZone })}
            </p>
          )}
          {dest?.enabled === false && (
            <p className="muted text-xs">{t("switchDisabled")}</p>
          )}
          {dest?.closesAt && (
            <p className="muted text-xs">
              {t("preservedClosing", {
                value: formatSavedOpening(dest.closesAt),
              })}
            </p>
          )}
          {!data.canEdit && <p className="muted text-xs">{t("readOnly")}</p>}
          {data.canEdit && !data.canApply && (
            <p className="muted text-xs">{approvalText("sensitiveHelp")}</p>
          )}
          {(changed || staleBinding) && (
            <InlineNotice tone="warning" announcement="status">
              {t(staleBinding ? "staleBinding" : "changed")}
            </InlineNotice>
          )}
          <fieldset className="relative min-w-0 space-y-2" disabled={blocked}>
            <legend className="sr-only">{t(audience)}</legend>
            <label className="flex min-h-11 items-center gap-2.5 text-sm font-medium lg:min-h-8">
              <input
                type="checkbox"
                checked={hasOpening}
                onChange={(event) => {
                  setHasOpening(event.target.checked);
                  setSaved(false);
                }}
              />
              {t("setOpening")}
            </label>
            {hasOpening && (
              <div className="space-y-1">
                <label className="label" htmlFor={inputId}>
                  {t("opening")}
                </label>
                <input
                  id={inputId}
                  type="datetime-local"
                  className="input min-h-11 w-full min-w-0 lg:min-h-10"
                  required
                  value={opening}
                  aria-describedby={`${inputId}-zone`}
                  onChange={(event) => {
                    setOpening(event.target.value);
                    setSaved(false);
                  }}
                />
                <p id={`${inputId}-zone`} className="muted text-xs">
                  {programTimeZoneInputLabel(opening, snapshot.timeZone, locale)}
                </p>
              </div>
            )}
          </fieldset>
          {approvalId && (
            <InlineNotice tone="warning" announcement="status">
              <p>{t("queued")}</p>
              <Link
                className="link inline-flex min-h-11 items-center lg:min-h-8"
                href={`/admin/approvals?request=${encodeURIComponent(approvalId)}`}
              >
                {t("viewRequest")}
              </Link>
            </InlineNotice>
          )}
          {error && (
            <StatusToast tone="error" announcement="alert">
              <NextRecruitmentError message={error} />
            </StatusToast>
          )}
          {saved && (
            <StatusToast tone="success" announcement="status">
              <p>
                {t("savedForTarget", { name: savedTarget })}{" "}
                {t(needsRead ? "savedPendingRead" : "saved")}
              </p>
            </StatusToast>
          )}
          <div className="flex flex-wrap items-center gap-2 pt-1">
            {data.canEdit && (
              <button
                className="btn-primary control-compact min-h-11 lg:min-h-8"
                disabled={blocked}
              >
                {busy
                  ? t("saving")
                  : !data.canApply
                    ? approvalText("requestAdmin")
                    : hasOpening
                      ? t("save")
                      : t("clear")}
              </button>
            )}
            <button
              type="button"
              className="btn-secondary control-compact min-h-11 lg:min-h-8"
              disabled={busy}
              onClick={() => void reload()}
            >
              {t(
                approvalId
                  ? "checkApproval"
                  : needsRead && !readChanged
                    ? "retryRead"
                    : "reload",
              )}
            </button>
          </div>
        </form>
      </section>
    );
  }

  return (
    <section className="card overflow-hidden" aria-label={t(audience)}>
      <div className="border-b border-slate-200 bg-slate-50 px-5 py-4">
        <h3 className="text-base font-semibold text-slate-900">{t(audience)}</h3>
        <p className="muted mt-1 text-sm">{t("destination", { name: snapshot.nextName })}</p>
      </div>
      <form className="space-y-4 p-5" onSubmit={(event) => { event.preventDefault(); void save(); }}>
        <NextRecruitmentReview snapshot={snapshot} audience={audience} compact />
        {!data.canEdit && <p className="muted text-sm">{t("readOnly")}</p>}
        {data.canEdit && !data.canApply && <p className="muted text-sm">{approvalText("sensitiveHelp")}</p>}
        {(changed || staleBinding) && <InlineNotice tone="warning" announcement="status">{t(staleBinding ? "staleBinding" : "changed")}</InlineNotice>}
        <fieldset className="relative min-w-0 space-y-3" disabled={blocked}>
          <legend className="sr-only">{t(audience)}</legend>
          <label className="flex min-h-11 items-center gap-3 text-sm font-medium lg:min-h-10">
            <input type="checkbox" checked={hasOpening} onChange={(event) => { setHasOpening(event.target.checked); setSaved(false); }} />
            {t("setOpening")}
          </label>
          {hasOpening ? <div className="space-y-1">
            <label className="label" htmlFor={inputId}>{t("opening")}</label>
            <input id={inputId} type="datetime-local" className="input min-h-11 min-w-0 lg:min-h-10" required value={opening} aria-describedby={`${inputId}-zone`} onChange={(event) => { setOpening(event.target.value); setSaved(false); }} />
            <p id={`${inputId}-zone`} className="muted text-xs">{programTimeZoneInputLabel(opening, snapshot.timeZone, locale)}</p>
          </div> : <p className="muted text-sm">{t("clearHelp")}</p>}
          <p className="muted text-sm">{t("elapsedHelp")}</p>
          {data.canEdit && <button className="btn-primary min-h-11 lg:min-h-10">{busy ? t("saving") : !data.canApply ? approvalText("requestAdmin") : hasOpening ? t("save") : t("clear")}</button>}
        </fieldset>
        {approvalId && <InlineNotice tone="warning" announcement="status"><p>{t("queued")}</p><Link className="link inline-flex min-h-11 items-center lg:min-h-10" href={`/admin/approvals?request=${encodeURIComponent(approvalId)}`}>{t("viewRequest")}</Link></InlineNotice>}
        {error && (
          <StatusToast tone="error" announcement="alert">
            <NextRecruitmentError message={error} />
          </StatusToast>
        )}
        {saved && (
          <StatusToast tone="success" announcement="status">
            <div className="space-y-1">
              <p>{t("savedForTarget", { name: savedTarget })}</p>
              <p>{t(needsRead ? "savedPendingRead" : "saved")}</p>
            </div>
          </StatusToast>
        )}
        <button type="button" className="btn-secondary min-h-11 lg:min-h-10" disabled={busy} onClick={() => void reload()}>{t(approvalId ? "checkApproval" : needsRead && !readChanged ? "retryRead" : "reload")}</button>
        <p className="muted text-xs">{t(approvalId ? "pendingReloadHelp" : "reloadHelp")}</p>
      </form>
    </section>
  );
}

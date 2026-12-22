"use client";
import { useRef, useState } from "react";
import { useTranslations } from "next-intl";
import { useRouter } from "next/navigation";
import { api } from "~/trpc/react";
import {
  NAME_ACCOUNT_TYPES,
  NAME_FIELD_KEYS,
  type NameAccountType,
  type NameFieldStates,
} from "~/lib/name-field-policy";
import { ProfileDialog } from "./profile-dialog";
import { useDialogPending } from "./ui/modal";
import { Button } from "./ui/button";
import { FormActions, InlineNotice, StatePanel } from "./ui/patterns";
import { StatusToast } from "./ui/top-toast";
import { QueuedApprovalNotice } from "./queued-approval-notice";
import { SummaryTable, TableAction, TableActions } from "./ui/summary-table";
import { queuedApprovalId } from "~/lib/approval-outcome";
import { localizeAccountErrorOrFallback } from "~/lib/account-error-message";
import { formatClientError } from "~/lib/client-error-message";
import {
  invalidateAndReport,
  type InvalidationTarget,
} from "~/lib/invalidate-refresh";
import { settleRefreshes } from "~/lib/settle-refreshes";
import { useProgramWriteAdmission } from "./program-write-admission";
import { useSafeLocale } from "./use-safe-locale";

export function ProgramNameSettings() {
  const t = useTranslations("nameFields");
  const roles = useTranslations("admin.users.roles");
  const query = api.program.nameFieldSettings.useQuery();
  const admission = useProgramWriteAdmission(!!query.data?.canEdit && !query.error);
  const [editing, setEditing] = useState<{
    accountType: NameAccountType;
    states: NameFieldStates;
    version: number;
  } | null>(null);
  const [generation, setGeneration] = useState(0);
  if (!query.data)
    return (
      <section className="card p-5">
        <StatePanel
          kind={query.error ? "error" : "loading"}
          title={t(query.error ? "loadFailed" : "loading")}
          action={
            query.error && (
              <Button onClick={() => void query.refetch()}>
                {t("refresh")}
              </Button>
            )
          }
        />
      </section>
    );
  const data = query.data;
  return (
    <section className="card space-y-4 p-5">
      <h2 className="section-title">{t("title")}</h2>
      <p className="muted text-sm">{t("help")}</p>
      {query.error && (
        <InlineNotice
          tone="error"
          announcement="alert"
          action={
            <Button onClick={() => void query.refetch()}>{t("refresh")}</Button>
          }
        >
          {t("loadFailed")}
        </InlineNotice>
      )}
      <SummaryTable sortable label={t("title")}>
        <thead>
          <tr>
            <th>{t("accountType")}</th>
            <th>{t("summary")}</th>
            <th className="table-actions-heading">{t("actions")}</th>
          </tr>
        </thead>
        <tbody>
          {NAME_ACCOUNT_TYPES.map((role) => (
            <tr key={role}>
              <td>{roles(role)}</td>
              <td>
                {t("requiredCount", {
                  count: NAME_FIELD_KEYS.filter(
                    (field) => data.policies[role][field] === "required",
                  ).length,
                })}{" "}
                ·{" "}
                {t("hiddenCount", {
                  count: NAME_FIELD_KEYS.filter(
                    (field) => data.policies[role][field] === "hidden",
                  ).length,
                })}
              </td>
              <TableActions>
                {data.canEdit && (
                  <TableAction
                    disabled={!admission.allowed}
                    onClick={() =>
                      setEditing({
                        accountType: role,
                        states: data.policies[role],
                        version: data.version,
                      })
                    }
                  >
                    {t("configure")}
                  </TableAction>
                )}
              </TableActions>
            </tr>
          ))}
        </tbody>
      </SummaryTable>
      {editing && (
        <ProfileDialog
          title={`${t("title")} · ${roles(editing.accountType)}`}
          onClose={() => setEditing(null)}
        >
          <NamePolicyEditor
            key={generation}
            initial={editing}
            canApply={data.canApply}
            disabled={!admission.allowed}
            onReload={async () => {
              const result = await query.refetch();
              if (!result.isSuccess)
                throw new Error(result.error?.message ?? t("loadFailed"));
              setEditing({
                accountType: editing.accountType,
                states: result.data.policies[editing.accountType],
                version: result.data.version,
              });
              setGeneration((value) => value + 1);
            }}
          />
        </ProfileDialog>
      )}
    </section>
  );
}
/** This one policy draft/version serves signup and shared profiles; sibling display/academic saves stay independent. */
function NamePolicyEditor({
  initial,
  canApply,
  disabled,
  onReload,
}: {
  initial: {
    accountType: NameAccountType;
    states: NameFieldStates;
    version: number;
  };
  canApply: boolean;
  disabled: boolean;
  onReload: () => Promise<void>;
}) {
  const t = useTranslations("nameFields");
  const names = useTranslations("personName");
  const requirements = useTranslations("signupFields");
  const approvals = useTranslations("approvals");
  const errorRecovery = useTranslations("errorRecovery");
  const locale = useSafeLocale();
  const admission = useProgramWriteAdmission(!disabled);
  const router = useRouter();
  const utils = api.useUtils();
  const [states, setStates] = useState(initial.states);
  const [version, setVersion] = useState(initial.version);
  const [reading, setReading] = useState(false);
  const [readFailed, setReadFailed] = useState(false);
  const [saved, setSaved] = useState(false);
  const [reloadFailed, setReloadFailed] = useState(false);
  const admitted = useRef(false);
  const committed = useRef(false);
  const [accepted, setAccepted] = useState(false);
  const save = api.program.setNameFields.useMutation();
  const pending = useDialogPending(save.isPending || reading);
  const synchronize = async () => {
    setReading(true);
    try {
      // Refresh only name-policy and signup/profile readers so unrelated query
      // errors cannot leave this accepted policy write permanently locked.
      const targets: (InvalidationTarget | undefined)[] = [
        utils.program?.nameFieldSettings,
        utils.program?.nameFieldPolicy,
        utils.program?.nameFieldsForProfile,
        utils.tutee?.signupOptions,
        utils.application?.options,
        utils.account?.me,
      ];
      await settleRefreshes(
        targets
          .filter((target): target is InvalidationTarget =>
            Boolean(target && typeof target.invalidate === "function"),
          )
          .map((target) => () => invalidateAndReport(target)),
      );
      const latest = await utils.program.nameFieldSettings.fetch(undefined, {
        staleTime: 0,
      });
      setVersion(latest.version);
      setStates(latest.policies[initial.accountType]);
      setReadFailed(false);
      committed.current = false;
      setAccepted(false);
      router.refresh();
    } catch {
      setReadFailed(true);
    } finally {
      setReading(false);
    }
  };
  return (
    <form
      className="space-y-4"
      onSubmit={async (event) => {
        event.preventDefault();
        if (!admission.isAllowed() || pending || admitted.current || committed.current)
          return;
        admitted.current = true;
        try {
          await save.mutateAsync({
            accountType: initial.accountType,
            states,
            expectedVersion: version,
          });
          committed.current = true;
          setAccepted(true);
          setSaved(true);
          await synchronize();
        } catch (error) {
          if (queuedApprovalId(error)) {
            committed.current = true;
            setAccepted(true);
          }
        } finally {
          admitted.current = false;
        }
      }}
    >
      <p className="muted text-sm">{t("help")}</p>
      <fieldset
        className="min-w-0 space-y-4"
        disabled={!admission.allowed || pending || accepted}
      >
        {NAME_FIELD_KEYS.map((field) => (
          <label key={field} className="block">
            <span className="label">{names(field)}</span>
            <select
              className="select w-full"
              value={states[field]}
              onChange={(event) => {
                setStates((before) => ({
                  ...before,
                  [field]: event.target.value as NameFieldStates[typeof field],
                }));
                setSaved(false);
              }}
            >
              {(["required", "optional", "hidden"] as const).map((state) => (
                <option key={state} value={state}>
                  {requirements(state)}
                </option>
              ))}
            </select>
          </label>
        ))}
        <FormActions>
          <Button type="submit" variant="primary">
            {pending
              ? t("saving")
              : canApply
                ? t("save")
                : approvals("requestAdmin")}
          </Button>
        </FormActions>
      </fieldset>
      {saved && (
        <StatusToast tone="success" announcement="status">
          {t("saved")}
        </StatusToast>
      )}
      {save.error?.data?.approvalId && (
        <QueuedApprovalNotice approvalId={save.error.data.approvalId} />
      )}
      {save.error && !save.error.data?.approvalId && (
        <InlineNotice
          tone="error"
          announcement="alert"
          action={
            !accepted && save.error.data?.code === "CONFLICT" ? (
              <Button
                size="compact"
                disabled={pending}
                onClick={async () => {
                  setReading(true);
                  setReloadFailed(false);
                  try {
                    await onReload();
                  } catch {
                    setReloadFailed(true);
                  } finally {
                    setReading(false);
                  }
                }}
              >
                {t("reload")}
              </Button>
            ) : undefined
          }
        >
          {localizeAccountErrorOrFallback(
            save.error.message,
            locale,
            formatClientError(save.error, (key) =>
              errorRecovery(key.replace(/^errorRecovery\./, "")),
            ),
          )}
        </InlineNotice>
      )}
      {readFailed && (
        <InlineNotice
          tone="error"
          announcement="alert"
          action={
            <Button disabled={pending} onClick={() => void synchronize()}>
              {t("refresh")}
            </Button>
          }
        >
          {t("refreshFailed")}
        </InlineNotice>
      )}
      {reloadFailed && (
        <InlineNotice tone="error" announcement="alert">
          {t("loadFailed")}
        </InlineNotice>
      )}
    </form>
  );
}

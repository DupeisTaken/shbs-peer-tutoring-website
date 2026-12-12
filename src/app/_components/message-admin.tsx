"use client";
import { useId, useState } from "react";
import {
  useSessionAccessDenied,
  useSessionPageScroll,
  useSessionViewState,
} from "./session-view-state";
import { viewEnum, viewPage } from "~/lib/session-view-state";
import { ParticipantName } from "./participant-name";
import { Button, ChoiceButton } from "./ui/button";
import { FieldError, useFormValidation } from "./ui/form-validation";
import { InlineNotice, FormActions } from "./ui/patterns";
import { StatusToast } from "./ui/top-toast";
import { QueuedApprovalNotice } from "./queued-approval-notice";
import { useActionReview } from "./ui/action-review";
import { queuedApprovalId } from "~/lib/approval-outcome";
import { INTERVENTION_REVIEW_DELAY_MS } from "~/lib/confirmation-timing";
import { useFormatter, useTranslations } from "next-intl";
import { api, type RouterInputs } from "~/trpc/react";
import { MessageGroupChoices } from "./message-inbox";
import { Pager } from "./student-portal";
import Link from "next/link";
import { useProgramWriteAdmission } from "./program-write-admission";
import { useSafeLocale } from "./use-safe-locale";
import { localizeAccountError } from "~/lib/account-error-message";

export function MessageAdmin() {
  const t = useTranslations("messaging");
  return (
    <div className="space-y-6">
      <p className="muted text-sm">{t("supervisionHelp")}</p>
      <Link
        className="link inline-flex min-h-11 items-center lg:min-h-8"
        href="/admin/program?panel=people"
      >
        {t("permissionsDestination")}
      </Link>
      <Supervision />
    </div>
  );
}
function Reason({
  value,
  setValue,
  invalid = false,
}: {
  value: string;
  setValue: (v: string) => void;
  invalid?: boolean;
}) {
  const t = useTranslations("messaging");
  const validationText = useTranslations("formValidation");
  const id = useId();
  return (
    <div>
      <label className="block">
        <span className="label">{t("reason")}</span>
        <input
          className="input w-full"
          required
          minLength={5}
          maxLength={1000}
          aria-invalid={invalid ? true : undefined}
          aria-describedby={invalid ? `${id}-error` : undefined}
          value={value}
          onChange={(e) => setValue(e.target.value)}
        />
      </label>
      <FieldError id={`${id}-error`}>
        {invalid
          ? value.trim()
            ? validationText("minCharacters", { count: 5 })
            : validationText("enterReason")
          : null}
      </FieldError>
    </div>
  );
}
function Supervision() {
  const t = useTranslations("messaging");
  const ui = useTranslations("uiPatterns");
  const interventions = useTranslations("admin.interventions");
  const actionReview = useTranslations("actionReview");
  const format = useFormatter();
  const [search, setSearch] = useState("");
  const [accessDenied, setAccessDenied] = useState(false);
  // Message text searches and conversation selections are private and never stored.
  const [rememberedPage, setRememberedPage] = useSessionViewState({
    id: "message-supervision.page.v1",
    initialState: 0,
    parse: viewPage,
    enabled: !accessDenied,
  });
  const [visibility, setVisibility] = useSessionViewState({
    id: "message-supervision.visibility.v1",
    initialState: "ALL",
    parse: viewEnum(["ALL", "VISIBLE", "HIDDEN"]),
    enabled: !accessDenied,
  });
  const [reason, setReason] = useState("");
  const {
    formRef: reasonContainerRef,
    attempted: reasonAttempted,
    markAttempted: markReasonAttempted,
    resetValidation: resetReasonValidation,
  } = useFormValidation<HTMLDivElement>();
  const [conversation, setConversation] = useState<{
    first: string;
    second: string;
    label: string;
  }>();
  const [privatePage, setPrivatePage] = useState(0);
  const privateQuery = !!search || !!conversation;
  const page = privateQuery ? privatePage : rememberedPage;
  const setPage = (value: number | ((previous: number) => number)) =>
    privateQuery ? setPrivatePage(value) : setRememberedPage(value);
  const rows = api.messaging.supervision.useQuery({
    search,
    page,
    visibility,
    conversation: conversation
      ? { first: conversation.first, second: conversation.second }
      : undefined,
  });
  const denied = useSessionAccessDenied(rows);
  // Reconcile before committing children: revoked access also clears remembered
  // navigation, while the query's denial latch survives transient read failures.
  if (accessDenied !== denied) setAccessDenied(denied);
  useSessionPageScroll({
    id: "message-supervision",
    scope: JSON.stringify([page, visibility]),
    ready: !!rows.data && !search && !conversation,
    enabled: !denied,
  });
  const review = api.messaging.review.useMutation({
    onSuccess: () => setReason(""),
  });
  const moderate = api.messaging.moderate.useMutation();
  const moderateReview = useActionReview();
  const supervisionApprovalId =
    review.error?.data?.approvalId ??
    (!moderateReview.alertActive ? moderate.error?.data?.approvalId : undefined);
  const mutationError =
    (review.error?.data?.approvalId ? null : review.error) ??
    (moderateReview.alertActive || moderate.error?.data?.approvalId
      ? null
      : moderate.error);
  if (denied)
    return <p role="alert">{rows.error?.message ?? ui("loadFailed")}</p>;
  return (
    <div className="space-y-4">
      {moderateReview.dialog}
      <InlineNotice tone="warning">
        {interventions("staffSupervisionNotice")}
      </InlineNotice>
      <div className="card warning-surface grid gap-4 p-5 md:grid-cols-2">
        <label className="block">
          <span className="label">{t("supervisionSearch")}</span>
          <input
            className="input w-full"
            value={search}
            maxLength={100}
            onChange={(e) => {
              setSearch(e.target.value);
              setPrivatePage(0);
              setPage(0);
              review.reset();
            }}
          />
        </label>
        <label className="block">
          <span className="label">{t("visibility")}</span>
          <select
            className="select w-full"
            value={visibility}
            onChange={(e) => {
              setVisibility(e.target.value as typeof visibility);
              setPage(0);
              review.reset();
            }}
          >
            {(["ALL", "VISIBLE", "HIDDEN"] as const).map((v) => (
              <option key={v} value={v}>
                {t(`visibilityOptions.${v}`)}
              </option>
            ))}
          </select>
        </label>
        <div ref={reasonContainerRef} className="md:col-span-2">
          <Reason
            value={reason}
            setValue={setReason}
            invalid={reasonAttempted && reason.trim().length < 5}
          />
        </div>
      </div>
      {conversation && (
        <div className="flex flex-wrap items-center gap-3 rounded-lg border border-blue-200 bg-blue-50 p-3 text-sm text-slate-900">
          <span>{conversation.label}</span>
          <button
            type="button"
            className="btn-secondary btn-sm"
            onClick={() => {
              setConversation(undefined);
              setPrivatePage(0);
              setPage(0);
              review.reset();
            }}
          >
            {t("clearConversation")}
          </button>
        </div>
      )}
      {supervisionApprovalId && (
        <QueuedApprovalNotice approvalId={supervisionApprovalId} />
      )}
      {rows.error && <p role="alert">{rows.error.message}</p>}
      {mutationError && (
        <StatusToast
          tone="error"
          announcement="alert"
          onDismiss={() => {
            if (review.error && !review.error.data?.approvalId)
              review.reset?.();
            if (moderate.error && !moderate.error.data?.approvalId)
              moderate.reset?.();
          }}
        >
          {mutationError.message}
        </StatusToast>
      )}
      {rows.isLoading && <p role="status">{t("loading")}</p>}
      {rows.data?.rows.length === 0 && (
        <p role="status" className="card muted p-5">
          {t("noMatches")}
        </p>
      )}
      {rows.data?.rows.map((row) => (
        <article key={row.id} className="card min-w-0 space-y-3 p-5">
          <div className="flex flex-wrap justify-between gap-2">
            <p className="font-semibold break-words">
              {row.sender?.name ?? row.senderId} →{" "}
              {row.recipient?.name ?? row.recipientId}
            </p>
            <time className="muted text-xs">
              {format.dateTime(row.createdAt, {
                dateStyle: "medium",
                timeStyle: "short",
              })}
            </time>
          </div>
          <p className="muted text-xs">
            {row.sender?.username ? `@${row.sender.username}` : row.senderId} →{" "}
            {row.recipient?.username
              ? `@${row.recipient.username}`
              : row.recipientId}{" "}
            ·{" "}
            {t(
              row.hiddenAt
                ? "visibilityOptions.HIDDEN"
                : "visibilityOptions.VISIBLE",
            )}
          </p>
          <button
            type="button"
            className="btn-secondary btn-sm"
            disabled={review.isPending || moderate.isPending}
            onClick={() => {
              if (reason.trim().length < 5) {
                markReasonAttempted();
                return;
              }
              resetReasonValidation();
              review.reset();
              review.mutate({ id: row.id, reason });
            }}
          >
            {t("openReview")}
          </button>{" "}
          <button
            type="button"
            className="btn-secondary btn-sm"
            onClick={() => {
              setConversation({
                first: row.senderId,
                second: row.recipientId,
                label: `${row.sender?.name ?? row.senderId} ↔ ${row.recipient?.name ?? row.recipientId}`,
              });
              setPrivatePage(0);
              setPage(0);
              setSearch("");
              review.reset();
            }}
          >
            {t("viewConversation")}
          </button>
          {review.data?.id === row.id && (
            <div className="space-y-4 border-t border-slate-200 pt-4">
              <p className="break-words whitespace-pre-wrap">
                {review.data.body}
              </p>
              <button
                type="button"
                className="btn-secondary"
                disabled={
                  moderate.isPending ||
                  moderateReview.blocked(`moderate:${row.id}:${!row.hiddenAt}`)
                }
                onClick={() => {
                  const hide = !row.hiddenAt;
                  moderateReview.open({
                    key: `moderate:${row.id}:${hide}`,
                    title: interventions("confirmMessageModerateTitle"),
                    description: interventions(
                      hide ? "confirmMessageHide" : "confirmMessageRestore",
                    ),
                    confirmLabel: t(hide ? "hide" : "restore"),
                    confirmVariant: hide ? "danger" : "primary",
                    tone: "warning",
                    confirmDelayMs: INTERVENTION_REVIEW_DELAY_MS,
                    reason: {
                      label: actionReview("reasonLabel"),
                      placeholder: actionReview("reasonPlaceholder"),
                      required: true,
                      minLength: 5,
                    },
                    approvalId: queuedApprovalId,
                    repeatAfterRefresh: true,
                    commit: (moderationReason) =>
                      moderate.mutateAsync({
                        id: row.id,
                        hide,
                        reason: moderationReason ?? "",
                      }),
                    refresh: async () => {
                      review.reset();
                      await rows.refetch();
                    },
                  });
                }}
              >
                {t(row.hiddenAt ? "restore" : "hide")}
              </button>
              <details>
                <summary className="min-h-11 cursor-pointer py-3 text-sm font-medium lg:min-h-8 lg:py-1.5">
                  {t("auditHistory")}
                </summary>
                <ul className="mt-3 space-y-2 text-xs">
                  {review.data.history.map((h) => (
                    <li
                      key={h.id}
                      className="rounded-md bg-slate-50 p-3 text-slate-900"
                    >
                      <p>
                        {t(`actions.${h.action}`)} ·{" "}
                        <span title={h.actorId}>{h.actorName}</span> ·{" "}
                        {format.dateTime(h.createdAt, {
                          dateStyle: "short",
                          timeStyle: "short",
                        })}
                      </p>
                      <p className="mt-1 break-words">{h.reason}</p>
                    </li>
                  ))}
                </ul>
              </details>
            </div>
          )}
        </article>
      ))}
      <Pager
        label={t("supervision")}
        page={page}
        more={!!rows.data?.more}
        setPage={(next) => {
          setPage(next);
          review.reset();
        }}
      />
    </div>
  );
}
/** Account policy belongs to Program Settings; each role/user editor keeps its own draft. */
export function MessagePermissions() {
  const t = useTranslations("messaging");
  const locale = useSafeLocale();
  const approvals = useTranslations("approvals");
  const roles = useTranslations("admin.users.roles");
  const settings = api.messaging.settings.useQuery();
  const [search, setSearch] = useState("");
  const [page, setPage] = useState(0);
  const [user, setUser] = useState<{
    id: string;
    name: string | null;
    username?: string | null;
  } | null>(null);
  const people = api.messaging.permissionUsers.useQuery({ search, page });
  return (
    <div className="space-y-6">
      <section className="space-y-4">
        <h2 className="section-title">{t("rolePermissions")}</h2>
        <p className="muted text-sm">{t("permissionHelp")}</p>
        <p className="muted text-sm">{approvals("sensitiveHelp")}</p>
        {settings.error && (
          <p role="alert">
            {localizeAccountError(settings.error.message, locale)}
          </p>
        )}
        <div className="grid gap-4 md:grid-cols-2 xl:grid-cols-3">
          {settings.data?.map((s) => (
            <PermissionEditor
              key={s.role}
              label={roles(s.role)}
              target={{ type: "ROLE", role: s.role }}
              groups={s.groups}
              showAuthorityHelp={false}
              readFailed={!!settings.error}
              onSaved={() => settings.refetch()}
            />
          ))}
        </div>
      </section>
      <section className="card space-y-4 p-5">
        <h2 className="section-title">{t("userOverrides")}</h2>
        <label className="block">
          <span className="label">{t("findUser")}</span>
          <input
            className="input w-full"
            value={search}
            maxLength={100}
            onChange={(e) => {
              setSearch(e.target.value);
              setPage(0);
            }}
          />
        </label>
        {people.error && (
          <p role="alert">
            {localizeAccountError(people.error.message, locale)}
          </p>
        )}
        {people.isLoading && <p role="status">{t("loading")}</p>}
        <div className="flex max-h-48 flex-wrap gap-2 overflow-y-auto">
          {people.data?.people.map((p) => (
            <ChoiceButton
              key={p.id}
              selected={user?.id === p.id}
              onClick={() => setUser(p)}
            >
              <ParticipantName name={p.name} username={p.username} /> ·{" "}
              {p.username ? `@${p.username}` : p.id} · {roles(p.role)}
            </ChoiceButton>
          ))}
        </div>
        {people.data?.people.length === 0 && (
          <p role="status">{t("noMatches")}</p>
        )}
        <Pager
          label={t("userOverrides")}
          page={page}
          more={!!people.data?.more}
          setPage={setPage}
        />
        {user && <UserPermission key={user.id} user={user} />}
      </section>
    </div>
  );
}
function UserPermission({
  user,
}: {
  user: { id: string; name: string | null; username?: string | null };
}) {
  const t = useTranslations("messaging");
  const locale = useSafeLocale();
  const [reason, setReason] = useState("");
  const {
    formRef: restrictContainerRef,
    attempted: restrictAttempted,
    markAttempted: markRestrictAttempted,
    resetValidation: resetRestrictValidation,
  } = useFormValidation<HTMLDivElement>();
  const permission = api.messaging.userPermission.useQuery({ userId: user.id });
  const admission = useProgramWriteAdmission(!!permission.data && !permission.error);
  const restrict = api.messaging.restrict.useMutation();
  const restrictReview = useActionReview();
  if (!permission.data)
    return (
      <p role={permission.error ? "alert" : "status"}>
        {permission.error
          ? localizeAccountError(permission.error.message, locale)
          : t("loading")}
      </p>
    );
  return (
    <div className="warning-surface space-y-4 rounded-lg border p-4">
      {restrictReview.dialog}
      <p className="font-semibold">
        <ParticipantName name={user.name} username={user.username} />
      </p>
      {permission.data.suspended && (
        <p role="alert" className="text-sm">
          {t("accountSuspended")}
        </p>
      )}
      <p className="text-sm">
        {t("effectiveSource", {
          source: t(`sources.${permission.data.source}`),
        })}
      </p>
      <PermissionEditor
        key={permission.data.source}
        label={t("effectivePermission")}
        target={{ type: "USER", userId: user.id }}
        groups={permission.data.groups}
        readFailed={!!permission.error}
        onSaved={() => permission.refetch()}
      />
      <div ref={restrictContainerRef} className="space-y-3">
        <p className="text-sm">
          {t(permission.data.restricted ? "restricted" : "unrestricted")}
        </p>
        <Reason
          value={reason}
          setValue={setReason}
          invalid={restrictAttempted && reason.trim().length < 5}
        />
        <button
          type="button"
          className="btn-secondary"
          disabled={
            !admission.allowed ||
            restrict.isPending ||
            restrictReview.blocked(
              `restrict:${user.id}:${!permission.data.restricted}`,
            )
          }
          onClick={() => {
            if (!admission.isAllowed() || restrict.isPending) return;
            if (reason.trim().length < 5) {
              markRestrictAttempted();
              return;
            }
            resetRestrictValidation();
            const nextRestricted = !permission.data.restricted;
            const capturedReason = reason.trim();
            restrictReview.open({
              key: `restrict:${user.id}:${nextRestricted}`,
              title: t(nextRestricted ? "restrictAccess" : "allowAccess"),
              description: t(
                permission.data.restricted ? "restricted" : "unrestricted",
              ),
              confirmLabel: t(
                nextRestricted ? "restrictAccess" : "allowAccess",
              ),
              confirmVariant: nextRestricted ? "danger" : "primary",
              tone: "warning",
              confirmDelayMs: INTERVENTION_REVIEW_DELAY_MS,
              approvalId: queuedApprovalId,
              repeatAfterRefresh: true,
              commit: () =>
                restrict.mutateAsync({
                  userId: user.id,
                  restricted: nextRestricted,
                  reason: capturedReason,
                }),
              refresh: async () => {
                setReason("");
                await permission.refetch();
              },
            });
          }}
        >
          {t(permission.data.restricted ? "allowAccess" : "restrictAccess")}
        </button>
        {!restrictReview.alertActive && queuedApprovalId(restrict.error) && (
          <QueuedApprovalNotice approvalId={queuedApprovalId(restrict.error)} />
        )}
        {!restrictReview.alertActive &&
          restrict.error &&
          !queuedApprovalId(restrict.error) && (
            <StatusToast
              tone="error"
              announcement="alert"
              onDismiss={() => restrict.reset?.()}
            >
              {localizeAccountError(restrict.error.message, locale)}
            </StatusToast>
          )}
        {!restrictReview.alertActive && restrict.isSuccess && (
          <StatusToast
            tone="success"
            announcement="status"
            onDismiss={() => restrict.reset?.()}
          >
            {t("saved")}
          </StatusToast>
        )}
      </div>
    </div>
  );
}
function PermissionEditor({
  label,
  target,
  groups,
  onSaved,
  showAuthorityHelp = true,
  readFailed = false,
}: {
  label: string;
  target: RouterInputs["messaging"]["setPermission"]["target"];
  groups: string[];
  onSaved: () => Promise<unknown>;
  showAuthorityHelp?: boolean;
  readFailed?: boolean;
}) {
  const t = useTranslations("messaging");
  const locale = useSafeLocale();
  const identity = api.account.me.useQuery();
  const canEdit =
    !identity.error && ["HEAD", "ADMIN"].includes(identity.data?.role ?? "");
  const admission = useProgramWriteAdmission(canEdit && !readFailed);
  const approvals = useTranslations("approvals");
  const groupKey = (items: readonly string[]) => [...items].sort().join(",");
  const [baseline, setBaseline] = useState(groups);
  const [value, setValue] = useState(groups);
  const [reason, setReason] = useState("");
  const { formRef, attempted, markAttempted, resetValidation } =
    useFormValidation<HTMLFormElement>();
  const save = api.messaging.setPermission.useMutation({
    onSuccess: async (_data, variables) => {
      setReason("");
      if (variables.groups !== null) {
        setBaseline(variables.groups);
        setValue(variables.groups);
      } else {
        setValue(baseline);
      }
      await onSaved();
    },
  });
  const isClean =
    groupKey(value) === groupKey(baseline) && reason === "" && !save.isPending;
  if (groupKey(groups) !== groupKey(baseline) && isClean) {
    setBaseline(groups);
    setValue(groups);
  }
  return (
    <form
      ref={formRef}
      noValidate
      className="card space-y-4 p-4"
      onSubmit={(e) => {
        e.preventDefault();
        if (!admission.isAllowed() || save.isPending) return;
        if (reason.trim().length < 5) {
          markAttempted();
          return;
        }
        resetValidation();
        save.mutate({
          target,
          groups: value as RouterInputs["messaging"]["setPermission"]["groups"],
          reason,
        });
      }}
    >
      <h3 className="font-semibold">{label}</h3>
      {showAuthorityHelp && (
        <p className="muted text-sm">{approvals("sensitiveHelp")}</p>
      )}
      <fieldset
        disabled={!admission.allowed || save.isPending}
        className="min-w-0 space-y-4"
      >
        <MessageGroupChoices
          value={value}
          onChange={setValue}
          disabled={save.isPending}
        />
        <Reason
          value={reason}
          setValue={setReason}
          invalid={attempted && reason.trim().length < 5}
        />
        <FormActions>
          <Button
            type="submit"
            variant="primary"
            disabled={save.isPending}
          >
            {t("save")}
          </Button>
          <Button
            disabled={save.isPending}
            onClick={() => {
              if (!admission.isAllowed() || save.isPending) return;
              if (reason.trim().length < 5) {
                markAttempted();
                return;
              }
              resetValidation();
              save.mutate({ target, groups: null, reason });
            }}
          >
            {t(target.type === "USER" ? "inherit" : "resetDefault")}
          </Button>
        </FormActions>
      </fieldset>
      {queuedApprovalId(save.error) && (
        <QueuedApprovalNotice approvalId={queuedApprovalId(save.error)} />
      )}
      {save.error && !queuedApprovalId(save.error) && (
        <StatusToast
          tone="error"
          announcement="alert"
          onDismiss={() => save.reset?.()}
        >
          {localizeAccountError(save.error.message, locale)}
        </StatusToast>
      )}
      {save.isSuccess && (
        <StatusToast
          tone="success"
          announcement="status"
          onDismiss={() => save.reset?.()}
        >
          {t("saved")}
        </StatusToast>
      )}
    </form>
  );
}

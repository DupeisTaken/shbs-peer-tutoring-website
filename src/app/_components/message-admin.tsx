"use client";
import { useContext, useEffect, useId, useRef, useState } from "react";
import { QueryClientContext } from "@tanstack/react-query";
import {
  useSessionAccessDenied,
  useSessionPageScroll,
  useSessionViewState,
} from "./session-view-state";
import { viewEnum, viewPage } from "~/lib/session-view-state";
import { trpcProcedureKey, trpcQueryKey } from "~/lib/trpc-query-key";
import { ParticipantName } from "./participant-name";
import { Button, ChoiceButton } from "./ui/button";
import { FieldError, useFormValidation } from "./ui/form-validation";
import { InlineNotice, FormActions, StatePanel } from "./ui/patterns";
import { StatusToast } from "./ui/top-toast";
import { QueuedApprovalNotice } from "./queued-approval-notice";
import { useActionReview } from "./ui/action-review";
import { queuedApprovalId } from "~/lib/approval-outcome";
import { INTERVENTION_REVIEW_DELAY_MS } from "~/lib/confirmation-timing";
import { useFormatter, useTranslations } from "next-intl";
import { api, type RouterInputs } from "~/trpc/react";
import { MessageGroupChoices } from "./message-inbox";
import { Pager } from "./ui/pager";
import Link from "next/link";
import { useProgramWriteAdmission } from "./program-write-admission";
import { useSafeLocale } from "./use-safe-locale";
import {
  localizeAccountErrorOrFallback,
  localizeClientError,
} from "~/lib/account-error-message";
import { formatClientError } from "~/lib/client-error-message";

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
            ? validationText("minCharacters", { min: 5 })
            : validationText("enterReason")
          : null}
      </FieldError>
    </div>
  );
}
function Supervision() {
  const t = useTranslations("messaging");
  const ui = useTranslations("uiPatterns");
  const errorRecovery = useTranslations("errorRecovery");
  const interventions = useTranslations("admin.interventions");
  const actionReview = useTranslations("actionReview");
  const locale = useSafeLocale();
  const recoveryText = (key: string) =>
    errorRecovery(key.replace(/^errorRecovery\./, ""));
  const format = useFormatter();
  const queryClient = useContext(QueryClientContext);
  const [search, setSearch] = useState("");
  const [accessDenied, setAccessDenied] = useState(false);
  const [reviewOpenedSeq, setReviewOpenedSeq] = useState(0);
  // Supervision searches and conversation selections are private and never stored.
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
  const supervisionInput = {
    search,
    page,
    visibility,
    conversation: conversation
      ? { first: conversation.first, second: conversation.second }
      : undefined,
  };
  const rows = api.messaging.supervision.useQuery(supervisionInput, {
    enabled: !accessDenied,
  });
  const denied = useSessionAccessDenied({
    ...rows,
    denialKey: "message-supervision-rows",
    queryKey: trpcQueryKey(
      api.messaging.supervision,
      ["messaging", "supervision"],
      supervisionInput,
    ),
  });
  // Reconcile before committing children: revoked access also clears remembered
  // navigation, while the query's denial latch survives transient read failures.
  if (accessDenied !== denied) setAccessDenied(denied);
  useEffect(() => {
    if (!denied || !queryClient) return;
    queryClient.removeQueries({
      queryKey: trpcProcedureKey(api.messaging.supervision, [
        "messaging",
        "supervision",
      ]),
    });
  }, [denied, queryClient]);
  useSessionPageScroll({
    id: "message-supervision",
    scope: JSON.stringify([page, visibility]),
    ready: !!rows.data && !search && !conversation,
    enabled: !denied,
  });
  const review = api.messaging.review.useMutation({
    onSuccess: () => {
      setReason("");
      setReviewOpenedSeq((value) => value + 1);
    },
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
    return (
      <StatePanel
        kind="denied"
        title={
          rows.error
            ? localizeClientError(
                rows.error,
                locale,
                formatClientError(rows.error, recoveryText),
              )
            : ui("loadFailed")
        }
        action={
          <Button
            size="compact"
            disabled={rows.isFetching}
            onClick={() => void rows.refetch()}
          >
            {t("retry")}
          </Button>
        }
      />
    );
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
      {reviewOpenedSeq > 0 && review.data && (
        <StatusToast
          key={`supervision-review-${reviewOpenedSeq}`}
          tone="success"
          announcement="status"
          onDismiss={() => setReviewOpenedSeq(0)}
        >
          {t("reviewOpened")}
        </StatusToast>
      )}
      {rows.error && (
        <p role="alert">
          {localizeClientError(
            rows.error,
            locale,
            formatClientError(rows.error, recoveryText),
          )}
        </p>
      )}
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
          {localizeClientError(
            mutationError,
            locale,
            formatClientError(mutationError, recoveryText),
          )}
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
            <span translate="no">
              {row.sender?.username ? `@${row.sender.username}` : row.senderId}
            </span>{" "}
            →{" "}
            <span translate="no">
              {row.recipient?.username
                ? `@${row.recipient.username}`
                : row.recipientId}
            </span>{" "}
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
                      await rows.refetch({ throwOnError: true });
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
  const ui = useTranslations("uiPatterns");
  const errorRecovery = useTranslations("errorRecovery");
  const locale = useSafeLocale();
  const recoveryText = (key: string) =>
    errorRecovery(key.replace(/^errorRecovery\./, ""));
  const approvals = useTranslations("approvals");
  const roles = useTranslations("admin.users.roles");
  const queryClient = useContext(QueryClientContext);
  const [deniedState, setDeniedState] = useState(false);
  const [search, setSearch] = useState("");
  const [page, setPage] = useState(0);
  const [user, setUser] = useState<{
    id: string;
    name: string | null;
    username?: string | null;
  } | null>(null);
  const settings = api.messaging.settings.useQuery(undefined, {
    enabled: !deniedState,
  });
  const peopleInput = { search, page };
  const people = api.messaging.permissionUsers.useQuery(peopleInput, {
    enabled: !deniedState,
  });
  const denied = useSessionAccessDenied(
    {
      ...settings,
      denialKey: "message-permissions-settings",
      queryKey: trpcQueryKey(api.messaging.settings, ["messaging", "settings"]),
    },
    {
      ...people,
      denialKey: "message-permissions-people",
      queryKey: trpcQueryKey(
        api.messaging.permissionUsers,
        ["messaging", "permissionUsers"],
        peopleInput,
      ),
    },
  );
  if (deniedState !== denied) setDeniedState(denied);
  useEffect(() => {
    if (!denied || !queryClient) return;
    queryClient.removeQueries({
      queryKey: trpcProcedureKey(api.messaging.settings, [
        "messaging",
        "settings",
      ]),
    });
    queryClient.removeQueries({
      queryKey: trpcProcedureKey(api.messaging.permissionUsers, [
        "messaging",
        "permissionUsers",
      ]),
    });
    queryClient.removeQueries({
      queryKey: trpcProcedureKey(api.messaging.userPermission, [
        "messaging",
        "userPermission",
      ]),
    });
  }, [denied, queryClient]);
  if (denied) {
    return (
      <StatePanel
        kind="denied"
        title={
          settings.error
            ? localizeClientError(
                settings.error,
                locale,
                formatClientError(settings.error, recoveryText),
              )
            : people.error
              ? localizeClientError(
                  people.error,
                  locale,
                  formatClientError(people.error, recoveryText),
                )
              : ui("loadFailed")
        }
        action={
          <Button
            size="compact"
            disabled={settings.isFetching || people.isFetching}
            onClick={() => {
              void settings.refetch();
              void people.refetch();
            }}
          >
            {t("retry")}
          </Button>
        }
      />
    );
  }
  return (
    <div className="space-y-6">
      <section className="space-y-4">
        <h2 className="section-title">{t("rolePermissions")}</h2>
        <p className="muted text-sm">{t("permissionHelp")}</p>
        <p className="muted text-sm">{approvals("sensitiveHelp")}</p>
        {settings.error && (
          <p role="alert">
            {localizeClientError(
              settings.error,
              locale,
              formatClientError(settings.error, recoveryText),
            )}
          </p>
        )}
        <div className="grid gap-4 md:grid-cols-2 xl:grid-cols-3">
          {settings.data?.map((s) => (
            <PermissionEditor
              key={s.role}
              label={roles(s.role)}
              target={{ type: "ROLE", role: s.role }}
              groups={s.groups}
              updatedAt={s.updatedAt ?? null}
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
            {localizeClientError(
              people.error,
              locale,
              formatClientError(people.error, recoveryText),
            )}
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
              <span translate="no">{p.username ? `@${p.username}` : p.id}</span>{" "}
              · {roles(p.role)}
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
        {user && (
          <UserPermission
            key={user.id}
            user={user}
            onRefreshPeople={() => people.refetch()}
          />
        )}
      </section>
    </div>
  );
}
function timestampMs(value: Date | null | undefined): number | null {
  return value ? new Date(value).getTime() : null;
}

function isUnavailableErrorCode(code: string | undefined): boolean {
  return code === "CONFLICT" || code === "NOT_FOUND";
}

function UserPermission({
  user,
  onRefreshPeople,
}: {
  user: { id: string; name: string | null; username?: string | null };
  onRefreshPeople?: () => Promise<unknown>;
}) {
  const t = useTranslations("messaging");
  const ui = useTranslations("uiPatterns");
  const approvals = useTranslations("approvals");
  const errorRecovery = useTranslations("errorRecovery");
  const locale = useSafeLocale();
  const recoveryText = (key: string) =>
    errorRecovery(key.replace(/^errorRecovery\./, ""));
  const localizeStringError = (msg: string) =>
    msg === ui("loadFailed")
      ? msg
      : localizeAccountErrorOrFallback(
          msg,
          locale,
          formatClientError({ message: msg }, recoveryText),
        );
  const queryClient = useContext(QueryClientContext);
  const [deniedState, setDeniedState] = useState(false);
  const [reason, setReason] = useState("");
  const [reloading, setReloading] = useState(false);
  const [reloadError, setReloadError] = useState<string | null>(null);
  const reloadingRef = useRef(false);
  const reloadErrorRef = useRef<string | null>(null);
  const restrictConflictRef = useRef(false);
  const reloadUserPermissionRef = useRef<(() => Promise<void>) | null>(null);
  const [restrictSnapshot, setRestrictSnapshot] = useState<{
    restricted: boolean;
    restrictionUpdatedAt: Date | null;
  } | null>(null);
  const {
    formRef: restrictContainerRef,
    attempted: restrictAttempted,
    markAttempted: markRestrictAttempted,
    resetValidation: resetRestrictValidation,
  } = useFormValidation<HTMLDivElement>();
  const permissionInput = { userId: user.id };
  const permission = api.messaging.userPermission.useQuery(permissionInput, {
    enabled: !deniedState,
  });
  const permissionQueryKey = trpcQueryKey(
    api.messaging.userPermission,
    ["messaging", "userPermission"],
    permissionInput,
  );
  const accessDenied = useSessionAccessDenied({
    ...permission,
    denialKey: `message-user-permission:${user.id}`,
    queryKey: permissionQueryKey,
  });
  if (deniedState !== accessDenied) setDeniedState(accessDenied);
  if (accessDenied && restrictSnapshot !== null) {
    setRestrictSnapshot(null);
  }
  const targetUnavailable = isUnavailableErrorCode(
    permission.error?.data?.code,
  );
  const admission = useProgramWriteAdmission(
    !!permission.data && !permission.error && !reloading && !accessDenied,
  );
  const restrict = api.messaging.restrict.useMutation();
  const restrictResetRef = useRef(restrict.reset);
  useEffect(() => {
    restrictResetRef.current = restrict.reset;
  }, [restrict.reset]);
  const restrictReview = useActionReview();
  const revokeRestrictReview = restrictReview.revoke;
  useEffect(() => {
    if (targetUnavailable || accessDenied) revokeRestrictReview();
  }, [targetUnavailable, accessDenied, revokeRestrictReview]);
  useEffect(() => {
    if (!accessDenied) return;
    restrictResetRef.current?.();
    queryClient?.removeQueries({
      queryKey: trpcQueryKey(
        api.messaging.userPermission,
        ["messaging", "userPermission"],
        { userId: user.id },
      ),
      exact: true,
    });
  }, [accessDenied, queryClient, user.id]);

  if (!accessDenied && permission.data && !restrictSnapshot) {
    setRestrictSnapshot({
      restricted: permission.data.restricted,
      restrictionUpdatedAt: permission.data.restrictionUpdatedAt ?? null,
    });
  }
  const restrictClean =
    reason === "" &&
    !restrict.isPending &&
    !restrict.error &&
    !restrictReview.busy &&
    !reloading &&
    !permission.error &&
    !accessDenied;
  if (
    !accessDenied &&
    permission.data &&
    restrictSnapshot &&
    restrictClean &&
    (permission.data.restricted !== restrictSnapshot.restricted ||
      timestampMs(permission.data.restrictionUpdatedAt) !==
        timestampMs(restrictSnapshot.restrictionUpdatedAt))
  ) {
    setRestrictSnapshot({
      restricted: permission.data.restricted,
      restrictionUpdatedAt: permission.data.restrictionUpdatedAt ?? null,
    });
  }

  const reloadUserPermission = async () => {
    if (reloadingRef.current) return;
    reloadingRef.current = true;
    reloadErrorRef.current = null;
    setReloading(true);
    setReloadError(null);
    try {
      const [result] = await Promise.all([
        permission.refetch(),
        onRefreshPeople?.(),
      ]);
      if (
        result &&
        typeof result === "object" &&
        "error" in result &&
        result.error
      ) {
        const err = result.error as {
          message?: string;
          data?: { code?: string };
        };
        if (isUnavailableErrorCode(err.data?.code)) {
          restrictConflictRef.current = false;
          reloadErrorRef.current = null;
          restrictReview.revoke();
          restrict.reset?.();
          return;
        }
        const message = err.message ?? ui("loadFailed");
        reloadErrorRef.current = message;
        setReloadError(message);
        return;
      }
      const fresh =
        result && typeof result === "object" && "data" in result
          ? result.data
          : permission.data;
      if (fresh) {
        setRestrictSnapshot({
          restricted: fresh.restricted,
          restrictionUpdatedAt: fresh.restrictionUpdatedAt ?? null,
        });
      }
      setReason("");
      resetRestrictValidation();
      restrictConflictRef.current = false;
      reloadErrorRef.current = null;
      restrict.reset?.();
      restrictReview.revoke();
    } catch (err) {
      const message = err instanceof Error ? err.message : ui("loadFailed");
      reloadErrorRef.current = message;
      setReloadError(message);
    } finally {
      reloadingRef.current = false;
      setReloading(false);
    }
  };
  useEffect(() => {
    reloadUserPermissionRef.current = reloadUserPermission;
  });

  if (accessDenied) {
    return (
      <StatePanel
        kind="denied"
        title={
          permission.error
            ? localizeClientError(
                permission.error,
                locale,
                formatClientError(permission.error, recoveryText),
              )
            : ui("loadFailed")
        }
        action={
          <Button
            size="compact"
            disabled={permission.isFetching || reloading}
            onClick={() => void reloadUserPermission()}
          >
            {t("retry")}
          </Button>
        }
      />
    );
  }

  if (!permission.data || targetUnavailable) {
    if (permission.error) {
      return (
        <div className="space-y-2">
          <InlineNotice
            tone="error"
            announcement="alert"
            action={
              <Button
                size="compact"
                disabled={reloading}
                onClick={() => void reloadUserPermission()}
              >
                {approvals("refresh")}
              </Button>
            }
          >
            {localizeClientError(
              permission.error,
              locale,
              formatClientError(permission.error, recoveryText),
            )}
          </InlineNotice>
          {reloadError && (
            <p role="alert">{localizeStringError(reloadError)}</p>
          )}
        </div>
      );
    }
    return <p role="status">{t("loading")}</p>;
  }

  const activeRestriction = restrictSnapshot ?? {
    restricted: permission.data.restricted,
    restrictionUpdatedAt: permission.data.restrictionUpdatedAt ?? null,
  };
  const restrictKey = `restrict:${user.id}:${activeRestriction.restrictionUpdatedAt ? new Date(activeRestriction.restrictionUpdatedAt).toISOString() : "none"}:${!activeRestriction.restricted}`;
  const restrictConflict = restrict.error?.data?.code === "CONFLICT";

  return (
    <div className="warning-surface space-y-4 rounded-lg border p-4">
      {restrictReview.dialog}
      <p className="font-semibold">
        <ParticipantName name={user.name} username={user.username} />
      </p>
      {permission.error && (
        <InlineNotice
          tone="error"
          announcement="alert"
          action={
            <Button
              size="compact"
              disabled={reloading}
              onClick={() => void reloadUserPermission()}
            >
              {approvals("refresh")}
            </Button>
          }
        >
          {localizeClientError(
            permission.error,
            locale,
            formatClientError(permission.error, recoveryText),
          )}
        </InlineNotice>
      )}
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
        updatedAt={permission.data.updatedAt ?? null}
        readFailed={!!permission.error}
        onSaved={() => permission.refetch()}
        onRefreshConflict={async () => {
          const [result] = await Promise.all([
            permission.refetch(),
            onRefreshPeople?.(),
          ]);
          return result;
        }}
      />
      <div ref={restrictContainerRef} className="space-y-3">
        <p className="text-sm">
          {t(activeRestriction.restricted ? "restricted" : "unrestricted")}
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
            reloading ||
            restrictReview.blocked(restrictKey)
          }
          onClick={() => {
            if (!admission.isAllowed() || restrict.isPending || reloading)
              return;
            if (reason.trim().length < 5) {
              markRestrictAttempted();
              return;
            }
            resetRestrictValidation();
            reloadErrorRef.current = null;
            setReloadError(null);
            const capturedExpectedRestricted = activeRestriction.restricted;
            const capturedExpectedUpdatedAt =
              activeRestriction.restrictionUpdatedAt;
            const nextRestricted = !capturedExpectedRestricted;
            const capturedReason = reason.trim();
            restrictReview.open({
              key: restrictKey,
              title: t(nextRestricted ? "restrictAccess" : "allowAccess"),
              description: t(
                capturedExpectedRestricted ? "restricted" : "unrestricted",
              ),
              confirmLabel: t(
                nextRestricted ? "restrictAccess" : "allowAccess",
              ),
              confirmVariant: nextRestricted ? "danger" : "primary",
              tone: "warning",
              confirmDelayMs: INTERVENTION_REVIEW_DELAY_MS,
              approvalId: queuedApprovalId,
              repeatAfterRefresh: true,
              renderError: (message) => (
                <div className="space-y-2">
                  <p>{localizeStringError(message)}</p>
                  {reloadErrorRef.current && (
                    <p>{localizeStringError(reloadErrorRef.current)}</p>
                  )}
                  {restrictConflictRef.current && (
                    <Button
                      size="compact"
                      disabled={reloadingRef.current}
                      onClick={() => void reloadUserPermissionRef.current?.()}
                    >
                      {approvals("refresh")}
                    </Button>
                  )}
                </div>
              ),
              commit: async () => {
                restrictConflictRef.current = false;
                try {
                  return await restrict.mutateAsync({
                    userId: user.id,
                    restricted: nextRestricted,
                    reason: capturedReason,
                    expectedUpdatedAt: capturedExpectedUpdatedAt,
                    expectedRestricted: capturedExpectedRestricted,
                  });
                } catch (err) {
                  const code =
                    err &&
                    typeof err === "object" &&
                    "data" in err &&
                    err.data &&
                    typeof err.data === "object" &&
                    "code" in err.data
                      ? (err.data as { code?: string }).code
                      : undefined;
                  restrictConflictRef.current = code === "CONFLICT";
                  throw err;
                }
              },
              refresh: async () => {
                setReason("");
                restrict.reset?.();
                const result = await permission.refetch();
                if (
                  result &&
                  typeof result === "object" &&
                  "error" in result &&
                  result.error
                ) {
                  throw result.error instanceof Error
                    ? result.error
                    : new Error(ui("loadFailed"));
                }
                const fresh =
                  result && typeof result === "object" && "data" in result
                    ? result.data
                    : undefined;
                if (fresh) {
                  setRestrictSnapshot({
                    restricted: fresh.restricted,
                    restrictionUpdatedAt: fresh.restrictionUpdatedAt ?? null,
                  });
                }
              },
            });
          }}
        >
          {t(activeRestriction.restricted ? "allowAccess" : "restrictAccess")}
        </button>
        {!restrictReview.alertActive && queuedApprovalId(restrict.error) && (
          <QueuedApprovalNotice approvalId={queuedApprovalId(restrict.error)} />
        )}
        {!restrictReview.alertActive &&
          restrict.error &&
          !queuedApprovalId(restrict.error) &&
          (restrictConflict ? (
            <InlineNotice
              tone="error"
              announcement="alert"
              action={
                <Button
                  size="compact"
                  disabled={reloading}
                  onClick={() => void reloadUserPermission()}
                >
                  {approvals("refresh")}
                </Button>
              }
            >
              {localizeClientError(
                restrict.error,
                locale,
                formatClientError(restrict.error, recoveryText),
              )}
            </InlineNotice>
          ) : (
            <StatusToast
              tone="error"
              announcement="alert"
              onDismiss={() => restrict.reset?.()}
            >
              {localizeClientError(
                restrict.error,
                locale,
                formatClientError(restrict.error, recoveryText),
              )}
            </StatusToast>
          ))}
        {reloadError && !restrictReview.alertActive && (
          <InlineNotice tone="error" announcement="alert">
            {localizeStringError(reloadError)}
          </InlineNotice>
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
  updatedAt = null,
  onSaved,
  onRefreshConflict,
  showAuthorityHelp = true,
  readFailed = false,
}: {
  label: string;
  target: RouterInputs["messaging"]["setPermission"]["target"];
  groups: string[];
  updatedAt?: Date | null;
  onSaved: () => Promise<unknown>;
  onRefreshConflict?: () => Promise<unknown>;
  showAuthorityHelp?: boolean;
  readFailed?: boolean;
}) {
  const t = useTranslations("messaging");
  const ui = useTranslations("uiPatterns");
  const errorRecovery = useTranslations("errorRecovery");
  const locale = useSafeLocale();
  const recoveryText = (key: string) =>
    errorRecovery(key.replace(/^errorRecovery\./, ""));
  const identity = api.account.me.useQuery();
  const canEdit =
    !identity.error && ["HEAD", "ADMIN"].includes(identity.data?.role ?? "");
  const [reloading, setReloading] = useState(false);
  const [reloadError, setReloadError] = useState<string | null>(null);
  const [postSaveRefreshFailed, setPostSaveRefreshFailed] = useState(false);
  const reloadingRef = useRef(false);
  const admission = useProgramWriteAdmission(
    canEdit && !readFailed && !reloading && !postSaveRefreshFailed,
  );
  const approvals = useTranslations("approvals");
  const groupKey = (items: readonly string[]) => [...items].sort().join(",");
  const [baseline, setBaseline] = useState(groups);
  const [value, setValue] = useState(groups);
  const [expectedUpdatedAt, setExpectedUpdatedAt] = useState<Date | null>(
    updatedAt,
  );
  const [reason, setReason] = useState("");
  const { formRef, attempted, markAttempted, resetValidation } =
    useFormValidation<HTMLFormElement>();
  const adoptFresh = (result: unknown) => {
    if (
      result &&
      typeof result === "object" &&
      "error" in result &&
      result.error
    ) {
      return;
    }
    const freshData =
      result && typeof result === "object" && "data" in result
        ? result.data
        : undefined;
    if (
      target.type === "USER" &&
      freshData &&
      typeof freshData === "object" &&
      "groups" in freshData
    ) {
      const fresh = freshData as {
        groups: string[];
        updatedAt?: Date | null;
      };
      setBaseline(fresh.groups);
      setValue(fresh.groups);
      setExpectedUpdatedAt(fresh.updatedAt ?? null);
    } else if (target.type === "ROLE" && Array.isArray(freshData)) {
      const match = (
        freshData as Array<{
          role: string;
          groups: string[];
          updatedAt?: Date | null;
        }>
      ).find((item) => item.role === target.role);
      if (match) {
        setBaseline(match.groups);
        setValue(match.groups);
        setExpectedUpdatedAt(match.updatedAt ?? null);
      }
    }
  };
  const save = api.messaging.setPermission.useMutation({
    onSuccess: async (_data, variables) => {
      setReason("");
      setReloadError(null);
      setPostSaveRefreshFailed(false);
      if (variables.groups !== null) {
        setBaseline(variables.groups);
        setValue(variables.groups);
      } else {
        setValue(baseline);
      }
      reloadingRef.current = true;
      setReloading(true);
      try {
        const result = await onSaved();
        if (
          result &&
          typeof result === "object" &&
          "error" in result &&
          result.error
        ) {
          const err = result.error as { message?: string };
          setPostSaveRefreshFailed(true);
          setReloadError(err.message ?? ui("loadFailed"));
          return;
        }
        adoptFresh(result);
      } catch (err) {
        setPostSaveRefreshFailed(true);
        setReloadError(err instanceof Error ? err.message : ui("loadFailed"));
      } finally {
        reloadingRef.current = false;
        setReloading(false);
      }
    },
  });
  const isClean =
    groupKey(value) === groupKey(baseline) &&
    reason === "" &&
    !save.isPending &&
    !save.error &&
    !reloading &&
    !postSaveRefreshFailed &&
    !readFailed;
  if (
    isClean &&
    (groupKey(groups) !== groupKey(baseline) ||
      timestampMs(updatedAt) !== timestampMs(expectedUpdatedAt))
  ) {
    setBaseline(groups);
    setValue(groups);
    setExpectedUpdatedAt(updatedAt);
  }
  const reloadConflict = async () => {
    if (reloadingRef.current) return;
    reloadingRef.current = true;
    setReloading(true);
    setReloadError(null);
    try {
      const result = await (onRefreshConflict
        ? onRefreshConflict()
        : onSaved());
      if (
        result &&
        typeof result === "object" &&
        "error" in result &&
        result.error
      ) {
        const err = result.error as {
          message?: string;
          data?: { code?: string };
        };
        if (isUnavailableErrorCode(err.data?.code)) {
          setPostSaveRefreshFailed(false);
          save.reset?.();
          return;
        }
        setReloadError(err.message ?? ui("loadFailed"));
        return;
      }
      adoptFresh(result);
      setPostSaveRefreshFailed(false);
      setReason("");
      resetValidation();
      save.reset?.();
    } catch (err) {
      setReloadError(err instanceof Error ? err.message : ui("loadFailed"));
    } finally {
      reloadingRef.current = false;
      setReloading(false);
    }
  };
  const saveConflict = save.error?.data?.code === "CONFLICT";
  return (
    <form
      ref={formRef}
      noValidate
      className="card space-y-4 p-4"
      onSubmit={(e) => {
        e.preventDefault();
        if (!admission.isAllowed() || save.isPending || reloading) return;
        if (reason.trim().length < 5) {
          markAttempted();
          return;
        }
        resetValidation();
        save.mutate({
          target,
          groups: value as RouterInputs["messaging"]["setPermission"]["groups"],
          reason,
          expectedUpdatedAt,
        });
      }}
    >
      <h3 className="font-semibold">{label}</h3>
      {showAuthorityHelp && (
        <p className="muted text-sm">{approvals("sensitiveHelp")}</p>
      )}
      <fieldset
        disabled={!admission.allowed || save.isPending || reloading}
        className="min-w-0 space-y-4"
      >
        <MessageGroupChoices
          value={value}
          onChange={setValue}
          disabled={save.isPending || reloading}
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
            disabled={save.isPending || reloading}
          >
            {t("save")}
          </Button>
          <Button
            disabled={save.isPending || reloading}
            onClick={() => {
              if (!admission.isAllowed() || save.isPending || reloading) return;
              if (reason.trim().length < 5) {
                markAttempted();
                return;
              }
              resetValidation();
              save.mutate({
                target,
                groups: null,
                reason,
                expectedUpdatedAt,
              });
            }}
          >
            {t(target.type === "USER" ? "inherit" : "resetDefault")}
          </Button>
        </FormActions>
      </fieldset>
      {queuedApprovalId(save.error) && (
        <QueuedApprovalNotice approvalId={queuedApprovalId(save.error)} />
      )}
      {save.error &&
        !queuedApprovalId(save.error) &&
        (saveConflict ? (
          <InlineNotice
            tone="error"
            announcement="alert"
            action={
              <Button
                size="compact"
                disabled={reloading}
                onClick={() => void reloadConflict()}
              >
                {approvals("refresh")}
              </Button>
            }
          >
            {localizeClientError(
              save.error,
              locale,
              formatClientError(save.error, recoveryText),
            )}
          </InlineNotice>
        ) : (
          <StatusToast
            tone="error"
            announcement="alert"
            onDismiss={() => save.reset?.()}
          >
            {localizeClientError(
              save.error,
              locale,
              formatClientError(save.error, recoveryText),
            )}
          </StatusToast>
        ))}
      {reloadError && (
        <InlineNotice
          tone={postSaveRefreshFailed ? "warning" : "error"}
          announcement="alert"
          action={
            postSaveRefreshFailed ? (
              <Button
                size="compact"
                disabled={reloading}
                onClick={() => void reloadConflict()}
              >
                {approvals("refresh")}
              </Button>
            ) : undefined
          }
        >
          {reloadError === ui("loadFailed")
            ? reloadError
            : localizeAccountErrorOrFallback(
                reloadError,
                locale,
                formatClientError({ message: reloadError }, recoveryText),
              )}
        </InlineNotice>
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

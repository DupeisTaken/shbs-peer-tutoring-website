"use client";
import {
  useSessionAccessDenied,
  useSessionPageScroll,
} from "~/app/_components/session-view-state";
import { useUnsavedChangesGuard } from "~/app/_components/use-unsaved-changes-guard";
import { QueuedApprovalNotice } from "~/app/_components/queued-approval-notice";
import { ProfileDialog } from "~/app/_components/profile-dialog";

import { useLocale, useTranslations, useFormatter } from "next-intl";
import { useEffect, useId, useRef, useState } from "react";
import { useQueryClient } from "@tanstack/react-query";
import { getQueryKey } from "@trpc/react-query";
import { QueryFeedback } from "~/app/_components/ui/query-feedback";
import { InlineNotice, StatePanel } from "~/app/_components/ui/patterns";
import { Button } from "~/app/_components/ui/button";
import {
  FieldError,
  useFormValidation,
} from "~/app/_components/ui/form-validation";

import { api } from "~/trpc/react";
import { useReadOnly } from "~/app/_components/read-only";
import { useActionReview } from "~/app/_components/ui/action-review";
import {
  invalidateAndReport,
  type InvalidationTarget,
} from "~/lib/invalidate-refresh";
import { settleRefreshes } from "~/lib/settle-refreshes";
import { queuedApprovalId } from "~/lib/approval-outcome";
import { localizeAccountErrorOrFallback } from "~/lib/account-error-message";
import { formatClientError } from "~/lib/client-error-message";

const invalidateIfPresent = (target?: InvalidationTarget) =>
  target ? invalidateAndReport(target) : Promise.resolve();
import {
  defaultAnnouncementAudience,
  selectAnnouncementRecipients,
} from "~/lib/announcement-recipients";
import { RecipientPicker } from "./recipient-picker";

type Announcement = {
  id: string;
  title: string;
  body: string;
  pinned: boolean;
  active: boolean;
  audienceRestricted: boolean;
  recipientTutorIds: string[];
  createdAt: Date;
  createdBy: { name: string | null } | null;
  _count: { acks: number };
};

type AnnouncementBaseline = {
  title: string;
  body: string;
  pinned: boolean;
  active: boolean;
};

function snapshotAnnouncement(a: Announcement): AnnouncementBaseline {
  return {
    title: a.title,
    body: a.body,
    pinned: a.pinned,
    active: a.active,
  };
}

function sameAnnouncementBaseline(
  left: AnnouncementBaseline,
  right: AnnouncementBaseline,
) {
  return (
    left.title === right.title &&
    left.body === right.body &&
    left.pinned === right.pinned &&
    left.active === right.active
  );
}

function AnnouncementCard({
  a,
  onChanged,
  onReload,
  readError,
  readRecoverySeq,
  readOnly,
  review,
}: {
  a: Announcement;
  onChanged: () => Promise<unknown>;
  onReload: () => Promise<Announcement[] | null>;
  readError: boolean;
  readRecoverySeq: number;
  readOnly: boolean;
  review: ReturnType<typeof useActionReview>;
}) {
  const t = useTranslations();
  const locale = useLocale();
  const format = useFormatter();
  const utils = api.useUtils();
  const [baseline, setBaseline] = useState<AnnouncementBaseline>(() =>
    snapshotAnnouncement(a),
  );
  const [title, setTitle] = useState(a.title);
  const [body, setBody] = useState(a.body);
  const [stalePreSaveProp, setStalePreSaveProp] =
    useState<AnnouncementBaseline | null>(null);
  const [conflictKind, setConflictKind] = useState<
    "CONFLICT" | "NOT_FOUND" | null
  >(null);
  const [synchronizing, setSynchronizing] = useState(false);
  const [refreshFailed, setRefreshFailed] = useState(false);
  const [reloading, setReloading] = useState(false);
  const [reloadFailed, setReloadFailed] = useState(false);
  const [seenRecoverySeq, setSeenRecoverySeq] = useState(readRecoverySeq);
  const submittingRef = useRef(false);
  const reloadAdmittedRef = useRef(false);
  const recoveringRef = useRef(false);
  const pendingUpdateRef = useRef<{
    preSaveProp: AnnouncementBaseline;
    baseline: AnnouncementBaseline;
    patch: Partial<AnnouncementBaseline>;
  } | null>(null);
  const fieldId = useId();
  const { formRef, attempted, markAttempted, resetValidation } =
    useFormValidation<HTMLFormElement>();

  const recover = async () => {
    if (recoveringRef.current) return;
    recoveringRef.current = true;
    setSynchronizing(true);
    try {
      await onChanged();
      setRefreshFailed(false);
    } catch {
      setRefreshFailed(true);
    } finally {
      recoveringRef.current = false;
      setSynchronizing(false);
    }
  };

  const update = api.admin.updateAnnouncement.useMutation({
    onSuccess: async (data, variables) => {
      const pending = pendingUpdateRef.current;
      pendingUpdateRef.current = null;
      const savedTitle = variables?.title ?? pending?.patch.title;
      const savedBody = variables?.body ?? pending?.patch.body;
      const savedPinned = variables?.pinned ?? pending?.patch.pinned;
      const savedActive = variables?.active ?? pending?.patch.active;
      const base = pending?.baseline ?? baseline;
      const nextBaseline: AnnouncementBaseline = {
        title:
          savedTitle !== undefined ? (data?.title ?? savedTitle) : base.title,
        body: savedBody !== undefined ? (data?.body ?? savedBody) : base.body,
        pinned:
          savedPinned !== undefined
            ? (data?.pinned ?? savedPinned)
            : base.pinned,
        active:
          savedActive !== undefined
            ? (data?.active ?? savedActive)
            : base.active,
      };
      if (
        pending?.preSaveProp &&
        !sameAnnouncementBaseline(pending.preSaveProp, nextBaseline)
      ) {
        setStalePreSaveProp(pending.preSaveProp);
      } else {
        setStalePreSaveProp(null);
      }
      setBaseline(nextBaseline);
      if (savedTitle !== undefined) setTitle(nextBaseline.title);
      if (savedBody !== undefined) setBody(nextBaseline.body);
      setConflictKind(null);
      setReloadFailed(false);
      if (savedTitle !== undefined || savedBody !== undefined) {
        resetValidation();
      }
      try {
        await recover();
      } finally {
        submittingRef.current = false;
      }
    },
    onError: (err) => {
      pendingUpdateRef.current = null;
      submittingRef.current = false;
      const code = err?.data?.code;
      if (code === "CONFLICT" || code === "NOT_FOUND") {
        setConflictKind(code);
      }
    },
    onSettled: () => {
      pendingUpdateRef.current = null;
      submittingRef.current = false;
    },
  });
  const del = api.admin.deleteAnnouncement.useMutation();

  const incoming = snapshotAnnouncement(a);
  const dirty = title !== baseline.title || body !== baseline.body;
  useUnsavedChangesGuard(dirty && !readOnly);
  const approvalId = queuedApprovalId(update.error);
  const errorCode = update.error?.data?.code;
  const isConflictError = errorCode === "CONFLICT";
  const isNotFoundError = errorCode === "NOT_FOUND";
  const activeConflictKind = isNotFoundError
    ? "NOT_FOUND"
    : isConflictError
      ? "CONFLICT"
      : conflictKind;

  if (seenRecoverySeq !== readRecoverySeq) {
    setSeenRecoverySeq(readRecoverySeq);
    if (reloadFailed) setReloadFailed(false);
  }

  if (
    stalePreSaveProp !== null &&
    !sameAnnouncementBaseline(incoming, stalePreSaveProp)
  ) {
    setStalePreSaveProp(null);
  }
  const isStalePreSaveProp =
    stalePreSaveProp !== null &&
    sameAnnouncementBaseline(incoming, stalePreSaveProp);

  // When locally clean without an in-flight write, unresolved conflict, or
  // pending refresh recovery, adopt incoming server updates into both the
  // draft and captured baseline so external edits never mark untouched cards dirty.
  if (
    !dirty &&
    !update.isPending &&
    !activeConflictKind &&
    !synchronizing &&
    !refreshFailed &&
    !reloading &&
    !isStalePreSaveProp &&
    !sameAnnouncementBaseline(incoming, baseline)
  ) {
    setBaseline(incoming);
    setTitle(incoming.title);
    setBody(incoming.body);
  }

  const busy =
    update.isPending ||
    synchronizing ||
    refreshFailed ||
    reloading ||
    review.blocked(a.id);
  const displayedPinned = readOnly ? a.pinned : baseline.pinned;
  const displayedActive = readOnly ? a.active : baseline.active;
  const displayedTitle = readOnly ? a.title : baseline.title;

  const reloadCard = async () => {
    if (
      busy ||
      submittingRef.current ||
      reloadAdmittedRef.current ||
      recoveringRef.current
    ) {
      return;
    }
    const preReloadProp = incoming;
    reloadAdmittedRef.current = true;
    setReloading(true);
    setReloadFailed(false);
    try {
      const freshList = await onReload();
      if (!freshList) {
        setReloadFailed(true);
        return;
      }
      const fresh = freshList.find((item) => item.id === a.id);
      setConflictKind(null);
      setReloadFailed(false);
      resetValidation();
      update.reset?.();
      if (fresh) {
        const freshSnap = snapshotAnnouncement(fresh);
        setStalePreSaveProp(
          sameAnnouncementBaseline(preReloadProp, freshSnap)
            ? null
            : preReloadProp,
        );
        setBaseline(freshSnap);
        setTitle(freshSnap.title);
        setBody(freshSnap.body);
      } else {
        setStalePreSaveProp(null);
      }
    } catch {
      setReloadFailed(true);
    } finally {
      reloadAdmittedRef.current = false;
      setReloading(false);
    }
  };

  const titleInvalid = attempted && !title.trim();
  const bodyInvalid = attempted && !body.trim();
  const titleErrorId = `${fieldId}-title-error`;
  const bodyErrorId = `${fieldId}-body-error`;

  return (
    <form
      ref={formRef}
      noValidate
      className={`card space-y-3 p-4 ${displayedActive ? "" : "bg-slate-50"}`}
      onSubmit={(e) => {
        e.preventDefault();
        if (
          readOnly ||
          !dirty ||
          busy ||
          submittingRef.current ||
          reloadAdmittedRef.current ||
          recoveringRef.current
        )
          return;
        if (!title.trim() || !body.trim()) {
          markAttempted();
          return;
        }
        const nextTitle = title.trim();
        const nextBody = body.trim();
        submittingRef.current = true;
        setReloadFailed(false);
        pendingUpdateRef.current = {
          preSaveProp: incoming,
          baseline,
          patch: { title: nextTitle, body: nextBody },
        };
        resetValidation();
        update.mutate({
          id: a.id,
          title: nextTitle,
          body: nextBody,
          expectedAnnouncement: baseline,
        });
      }}
    >
      {/* Explicit sibling tracks align badges with the input rectangle, avoiding
       * auto-placement of a spanning label after reserved badge grid cells. */}
      <div>
        <div className="grid grid-cols-[minmax(0,1fr)_auto_auto] items-center gap-x-2 gap-y-1">
          {readOnly ? (
            <span className="min-w-0 font-semibold [overflow-wrap:anywhere] text-slate-900">
              {a.title}
            </span>
          ) : (
            <>
              <label
                className="label col-span-3 row-start-1 mb-0"
                htmlFor={`${fieldId}-title`}
              >
                {t("admin.announcements.new.titlePlaceholder")}
              </label>
              <input
                id={`${fieldId}-title`}
                className="input col-span-3 row-start-2 w-full min-w-0 font-semibold lg:col-span-1"
                disabled={busy}
                aria-invalid={titleInvalid || undefined}
                aria-describedby={titleInvalid ? titleErrorId : undefined}
                value={title}
                onChange={(e) => setTitle(e.target.value)}
              />
            </>
          )}
          {displayedPinned && (
            <span
              className={`badge-slate ${readOnly ? "" : "col-start-2 row-start-3 lg:row-start-2"}`}
            >
              {t("admin.announcements.badge.pinned")}
            </span>
          )}
          <span
            className={`${displayedActive ? "badge-green" : "badge-slate"} ${readOnly ? "" : "col-start-3 row-start-3 lg:row-start-2"}`}
          >
            {displayedActive
              ? t("admin.announcements.badge.active")
              : t("admin.announcements.badge.inactive")}
          </span>
        </div>
        {!readOnly && (
          <FieldError id={titleErrorId}>
            {titleInvalid ? t("formValidation.titleRequired") : null}
          </FieldError>
        )}
      </div>
      {readOnly ? (
        <p className="whitespace-pre-wrap [overflow-wrap:anywhere] text-slate-700">
          {a.body}
        </p>
      ) : (
        <div>
          <label className="block" htmlFor={`${fieldId}-body`}>
            <span className="label">
              {t("admin.announcements.messageLabel")}
            </span>
            <textarea
              id={`${fieldId}-body`}
              className="textarea w-full"
              rows={3}
              disabled={busy}
              aria-invalid={bodyInvalid || undefined}
              aria-describedby={bodyInvalid ? bodyErrorId : undefined}
              value={body}
              onChange={(e) => setBody(e.target.value)}
            />
          </label>
          <FieldError id={bodyErrorId}>
            {bodyInvalid ? t("formValidation.enterMessage") : null}
          </FieldError>
        </div>
      )}
      <div className="flex flex-col gap-2.5 sm:flex-row sm:flex-wrap sm:items-center sm:justify-between">
        <div className="flex flex-wrap items-center gap-2">
          {!readOnly && (
            <button
              type="submit"
              className="btn-primary btn-sm"
              disabled={!dirty || busy}
            >
              {t("admin.announcements.card.save")}
            </button>
          )}
          {!readOnly && (
            <button
              type="button"
              className="btn-secondary btn-sm"
              disabled={busy}
              onClick={() => {
                if (
                  readOnly ||
                  busy ||
                  submittingRef.current ||
                  reloadAdmittedRef.current ||
                  recoveringRef.current
                )
                  return;
                const nextPinned = !baseline.pinned;
                submittingRef.current = true;
                setReloadFailed(false);
                pendingUpdateRef.current = {
                  preSaveProp: incoming,
                  baseline,
                  patch: { pinned: nextPinned },
                };
                update.mutate({
                  id: a.id,
                  pinned: nextPinned,
                  expectedAnnouncement: baseline,
                });
              }}
            >
              {displayedPinned
                ? t("admin.announcements.card.unpin")
                : t("admin.announcements.card.pin")}
            </button>
          )}
          {!readOnly && (
            <button
              type="button"
              className="btn-secondary btn-sm"
              disabled={busy}
              onClick={() => {
                if (
                  readOnly ||
                  busy ||
                  submittingRef.current ||
                  reloadAdmittedRef.current ||
                  recoveringRef.current
                )
                  return;
                const nextActive = !baseline.active;
                submittingRef.current = true;
                setReloadFailed(false);
                pendingUpdateRef.current = {
                  preSaveProp: incoming,
                  baseline,
                  patch: { active: nextActive },
                };
                update.mutate({
                  id: a.id,
                  active: nextActive,
                  expectedAnnouncement: baseline,
                });
              }}
            >
              {displayedActive
                ? t("admin.announcements.card.deactivate")
                : t("admin.announcements.card.reactivate")}
            </button>
          )}
          <span className="muted text-xs">
            {t("admin.announcements.card.dismissed", { count: a._count.acks })}{" "}
            ·{" "}
            {format.dateTime(new Date(a.createdAt), {
              year: "numeric",
              month: "short",
              day: "numeric",
            })}
            {a.createdBy?.name ? ` · ${a.createdBy.name}` : ""}
          </span>
        </div>
        {!readOnly && (
          <button
            type="button"
            className="link-danger self-start text-sm sm:ms-auto sm:self-center"
            disabled={busy}
            onClick={() => {
              if (
                readOnly ||
                busy ||
                submittingRef.current ||
                reloadAdmittedRef.current ||
                recoveringRef.current
              )
                return;
              review.open({
                key: a.id,
                title: t("admin.announcements.card.confirmDelete"),
                description: t("actionReview.announcementHelp"),
                details: <p>{displayedTitle}</p>,
                confirmLabel: t("common.delete"),
                commit: () => del.mutateAsync({ id: a.id }),
                refresh: () =>
                  settleRefreshes([
                    () => invalidateAndReport(utils.admin.announcements),
                    () => invalidateIfPresent(utils.tutor?.myAnnouncements),
                  ]),
                approvalId: queuedApprovalId,
              });
            }}
          >
            {t("admin.announcements.card.delete")}
          </button>
        )}
      </div>
      <p className="muted text-xs">
        {a.audienceRestricted
          ? t("admin.announcements.recipients.frozenCount", {
              count: a.recipientTutorIds.length,
            })
          : t("admin.announcements.recipients.legacy")}
      </p>
      {approvalId ? (
        <QueuedApprovalNotice approvalId={approvalId} />
      ) : (
        <>
          {activeConflictKind && (
            <InlineNotice
              tone="error"
              announcement={
                update.error && !isConflictError && !isNotFoundError
                  ? "status"
                  : "alert"
              }
              action={
                <Button
                  size="compact"
                  disabled={busy}
                  onClick={() => void reloadCard()}
                >
                  {t("profileCompletion.reload")}
                </Button>
              }
            >
              {t(
                activeConflictKind === "NOT_FOUND"
                  ? "errorRecovery.notFound"
                  : "errorRecovery.conflict",
              )}
            </InlineNotice>
          )}
          {update.error && !isConflictError && !isNotFoundError && (
            <p role="alert" className="text-sm text-red-700">
              {localizeAccountErrorOrFallback(
                update.error.message,
                locale,
                formatClientError(update.error, (key) => t(key)),
              )}
            </p>
          )}
        </>
      )}
      {reloadFailed && !readError && (
        <InlineNotice tone="warning" announcement="alert">
          {t("managementRecovery.refreshFailed", {
            section: t("admin.announcements.title"),
          })}
        </InlineNotice>
      )}
      {refreshFailed && (
        <InlineNotice
          tone="warning"
          announcement="status"
          action={
            <Button
              size="compact"
              disabled={synchronizing}
              onClick={() => void recover()}
            >
              {t("profileCompletion.retryRefresh")}
            </Button>
          }
        >
          {t("profileCompletion.refreshFailed")}
        </InlineNotice>
      )}
    </form>
  );
}

export default function AnnouncementsPage() {
  const t = useTranslations();
  const locale = useLocale();
  const readOnly = useReadOnly();
  // The list owns review lifetime so removing a card cannot dismiss a pending
  // refresh or its read-only recovery.
  const review = useActionReview();
  const utils = api.useUtils();
  const fieldId = useId();
  const queryClient = useQueryClient();
  const [denied, setDenied] = useState({
    announcements: false,
    candidates: false,
  });
  const announcements = api.admin.announcements.useQuery(undefined, {
    enabled: !denied.announcements,
  });
  const candidates = api.admin.announcementCandidates.useQuery(undefined, {
    enabled: !readOnly && !denied.candidates,
  });
  const accessState = (query: {
    error: unknown;
    isSuccess?: boolean;
    isFetching?: boolean;
    data: unknown;
  }) => ({
    error: query.error,
    isSuccess: query.isSuccess ?? (!query.error && query.data !== undefined),
    isFetching: query.isFetching,
  });
  const announcementsHidden = useSessionAccessDenied(
    accessState(announcements),
  );
  const candidatesHidden = useSessionAccessDenied(accessState(candidates));
  if (
    denied.announcements !== announcementsHidden ||
    denied.candidates !== candidatesHidden
  )
    setDenied({
      announcements: announcementsHidden,
      candidates: candidatesHidden,
    });
  useSessionPageScroll({
    id: "announcements-v1",
    ready: announcements.data !== undefined && !announcementsHidden,
    enabled: !announcementsHidden,
  });
  const revokeReview = review.revoke;
  useEffect(() => {
    if (announcementsHidden) {
      queryClient.removeQueries({
        queryKey: getQueryKey(api.admin.announcements, undefined, "query"),
        exact: true,
      });
      revokeReview();
    }
  }, [announcementsHidden, queryClient, revokeReview]);
  useEffect(() => {
    if (candidatesHidden) {
      queryClient.removeQueries({
        queryKey: getQueryKey(
          api.admin.announcementCandidates,
          undefined,
          "query",
        ),
        exact: true,
      });
    }
  }, [candidatesHidden, queryClient]);
  const [createOpen, setCreateOpen] = useState(false);
  const [readRecoverySeq, setReadRecoverySeq] = useState(0);
  const [audience, setAudience] = useState(defaultAnnouncementAudience);
  const recipientCount = selectAnnouncementRecipients(
    candidatesHidden ? [] : (candidates.data ?? []),
    audience,
  ).length;
  const refreshAnnouncements = () =>
    settleRefreshes([
      () => invalidateAndReport(utils.admin.announcements),
      () => invalidateIfPresent(utils.tutor?.myAnnouncements),
    ]);
  const reloadAnnouncements = async (): Promise<Announcement[] | null> => {
    try {
      const result = await announcements.refetch();
      if (result.isSuccess && Array.isArray(result.data)) {
        return result.data;
      }
      return null;
    } catch {
      return null;
    }
  };

  const [title, setTitle] = useState("");
  const [body, setBody] = useState("");
  const [pinned, setPinned] = useState(false);
  const createSubmittingRef = useRef(false);
  const createRefreshingRef = useRef(false);
  const [createRefreshing, setCreateRefreshing] = useState(false);
  const [createRefreshFailed, setCreateRefreshFailed] = useState(false);
  const {
    formRef: createFormRef,
    attempted: createAttempted,
    markAttempted: markCreateAttempted,
    resetValidation: resetCreateValidation,
  } = useFormValidation<HTMLFormElement>();
  const recoverCreateRefresh = async () => {
    if (createRefreshingRef.current) return;
    createRefreshingRef.current = true;
    setCreateRefreshing(true);
    try {
      await refreshAnnouncements();
      setCreateRefreshFailed(false);
    } catch {
      setCreateRefreshFailed(true);
    } finally {
      createRefreshingRef.current = false;
      setCreateRefreshing(false);
    }
  };
  const create = api.admin.createAnnouncement.useMutation({
    onSuccess: async () => {
      setCreateOpen(false);
      setTitle("");
      setBody("");
      setPinned(false);
      setAudience(defaultAnnouncementAudience());
      resetCreateValidation();
      try {
        await recoverCreateRefresh();
      } finally {
        createSubmittingRef.current = false;
      }
    },
    onError: () => {
      createSubmittingRef.current = false;
    },
    onSettled: () => {
      createSubmittingRef.current = false;
    },
  });
  const createApprovalId = queuedApprovalId(create.error);
  const openCreate = () => {
    if (create.isPending || createSubmittingRef.current || createRefreshing)
      return;
    create.reset();
    resetCreateValidation();
    setCreateOpen(true);
  };
  const closeCreate = () => {
    if (create.isPending || createSubmittingRef.current || createRefreshing)
      return;
    create.reset();
    resetCreateValidation();
    setCreateOpen(false);
  };
  const createTitleInvalid = createAttempted && !title.trim();
  const createBodyInvalid = createAttempted && !body.trim();
  const createRecipientsInvalid = createAttempted && !recipientCount;
  const createTitleErrorId = `${fieldId}-title-error`;
  const createBodyErrorId = `${fieldId}-body-error`;
  const createRecipientsErrorId = `${fieldId}-recipients-error`;

  return (
    <div className="space-y-6">
      {!readOnly && !announcementsHidden && review.dialog}
      <div>
        <div className="flex flex-wrap items-center justify-between gap-3">
          <h1 className="page-title">{t("admin.announcements.title")}</h1>
          {!readOnly && !announcementsHidden && (
            <Button
              variant="primary"
              disabled={create.isPending}
              onClick={openCreate}
            >
              {t("admin.announcements.create")}
            </Button>
          )}
        </div>
        <p className="muted mt-1">{t("admin.announcements.subtitle")}</p>
      </div>

      {!readOnly && !announcementsHidden && createOpen && (
        <ProfileDialog
          title={t("admin.announcements.new.title")}
          size="wide"
          pending={create.isPending}
          onClose={closeCreate}
        >
          <form
            ref={createFormRef}
            noValidate
            className="space-y-3"
            onSubmit={(e) => {
              e.preventDefault();
              if (
                createSubmittingRef.current ||
                create.isPending ||
                createRefreshing ||
                candidates.isLoading ||
                candidates.isError ||
                candidatesHidden
              )
                return;
              if (!title.trim() || !body.trim() || !recipientCount) {
                markCreateAttempted();
                return;
              }
              resetCreateValidation();
              createSubmittingRef.current = true;
              create.mutate({
                title: title.trim(),
                body: body.trim(),
                pinned,
                audience,
              });
            }}
          >
            <div>
              <label className="block" htmlFor={`${fieldId}-title`}>
                <span className="label">
                  {t("admin.announcements.new.titlePlaceholder")}
                </span>
                <input
                  id={`${fieldId}-title`}
                  className="input w-full"
                  aria-invalid={createTitleInvalid || undefined}
                  aria-describedby={
                    createTitleInvalid ? createTitleErrorId : undefined
                  }
                  placeholder={t("admin.announcements.new.titlePlaceholder")}
                  value={title}
                  onChange={(e) => setTitle(e.target.value)}
                />
              </label>
              <FieldError id={createTitleErrorId}>
                {createTitleInvalid ? t("formValidation.titleRequired") : null}
              </FieldError>
            </div>
            <div>
              <label className="block" htmlFor={`${fieldId}-body`}>
                <span className="label">
                  {t("admin.announcements.messageLabel")}
                </span>
                <textarea
                  id={`${fieldId}-body`}
                  className="textarea w-full"
                  rows={3}
                  aria-invalid={createBodyInvalid || undefined}
                  aria-describedby={
                    createBodyInvalid ? createBodyErrorId : undefined
                  }
                  placeholder={t("admin.announcements.new.messagePlaceholder")}
                  value={body}
                  onChange={(e) => setBody(e.target.value)}
                />
              </label>
              <FieldError id={createBodyErrorId}>
                {createBodyInvalid ? t("formValidation.enterMessage") : null}
              </FieldError>
            </div>
            {candidatesHidden ? (
              <StatePanel
                kind="denied"
                title={t("managementRecovery.denied", {
                  section: t("admin.announcements.recipients.button"),
                })}
                action={
                  <Button
                    disabled={candidates.isFetching}
                    onClick={() => void candidates.refetch()}
                  >
                    {t("managementRecovery.retry", {
                      section: t("admin.announcements.recipients.button"),
                    })}
                  </Button>
                }
              />
            ) : (
              <QueryFeedback
                hasData={candidates.data !== undefined}
                loading={candidates.data === undefined}
                error={!!candidates.error}
                retrying={candidates.isFetching}
                loadingTitle={t("managementRecovery.loading", {
                  section: t("admin.announcements.recipients.button"),
                })}
                errorTitle={t(
                  candidates.data === undefined
                    ? "managementRecovery.loadFailed"
                    : "managementRecovery.refreshFailed",
                  { section: t("admin.announcements.recipients.button") },
                )}
                retryLabel={t("managementRecovery.retry", {
                  section: t("admin.announcements.recipients.button"),
                })}
                onRetry={() => void candidates.refetch()}
              />
            )}
            {!candidatesHidden && candidates.data !== undefined && (
              <div>
                <div
                  role="group"
                  aria-label={t("admin.announcements.recipients.button")}
                  className={
                    createRecipientsInvalid ? "field-group-invalid" : undefined
                  }
                  data-invalid={createRecipientsInvalid ? "true" : undefined}
                  aria-describedby={
                    createRecipientsInvalid
                      ? createRecipientsErrorId
                      : undefined
                  }
                >
                  <RecipientPicker
                    candidates={candidates.data ?? []}
                    audience={audience}
                    onChange={setAudience}
                    loading={candidates.isLoading}
                  />
                </div>
                <FieldError id={createRecipientsErrorId}>
                  {createRecipientsInvalid
                    ? t("formValidation.selectRecipient")
                    : null}
                </FieldError>
              </div>
            )}
            {createApprovalId ? (
              <QueuedApprovalNotice approvalId={createApprovalId} />
            ) : (
              create.error && (
                <p role="alert" className="text-sm text-red-700">
                  {localizeAccountErrorOrFallback(
                    create.error.message,
                    locale,
                    formatClientError(create.error, (key) => t(key)),
                  )}
                </p>
              )
            )}
            <div className="flex flex-wrap items-center gap-3">
              <label className="flex min-h-11 items-center gap-2 text-sm text-slate-700 lg:min-h-8">
                <input
                  type="checkbox"
                  checked={pinned}
                  onChange={(e) => setPinned(e.target.checked)}
                />
                {t("admin.announcements.new.pinLabel")}
              </label>
              <button
                type="submit"
                className="btn-primary btn-sm"
                disabled={
                  create.isPending ||
                  candidates.isLoading ||
                  candidates.isError ||
                  candidatesHidden
                }
              >
                {create.isPending
                  ? t("admin.announcements.new.posting")
                  : t("admin.announcements.new.broadcast")}
              </button>
            </div>
          </form>
        </ProfileDialog>
      )}

      <div className="space-y-3">
        {createRefreshFailed && (
          <InlineNotice
            tone="warning"
            announcement="status"
            action={
              <Button
                size="compact"
                disabled={createRefreshing}
                onClick={() => void recoverCreateRefresh()}
              >
                {t("profileCompletion.retryRefresh")}
              </Button>
            }
          >
            {t("profileCompletion.refreshFailed")}
          </InlineNotice>
        )}
        {announcementsHidden ? (
          <StatePanel
            kind="denied"
            title={t("managementRecovery.denied", {
              section: t("admin.announcements.title"),
            })}
            action={
              <Button
                disabled={announcements.isFetching}
                onClick={() => void announcements.refetch()}
              >
                {t("managementRecovery.retry", {
                  section: t("admin.announcements.title"),
                })}
              </Button>
            }
          />
        ) : (
          <QueryFeedback
            hasData={announcements.data !== undefined}
            loading={announcements.data === undefined}
            error={!!announcements.error}
            retrying={announcements.isFetching}
            loadingTitle={t("managementRecovery.loading", {
              section: t("admin.announcements.title"),
            })}
            errorTitle={t(
              announcements.data === undefined
                ? "managementRecovery.loadFailed"
                : "managementRecovery.refreshFailed",
              { section: t("admin.announcements.title") },
            )}
            retryLabel={t("managementRecovery.retry", {
              section: t("admin.announcements.title"),
            })}
            onRetry={() => {
              void announcements
                .refetch()
                .then((result) => {
                  if (result.isSuccess) {
                    setReadRecoverySeq((seq) => seq + 1);
                  }
                })
                .catch(() => undefined);
            }}
          />
        )}
        {(announcementsHidden ? [] : (announcements.data ?? [])).map((a) => (
          <AnnouncementCard
            key={a.id}
            a={a}
            onChanged={refreshAnnouncements}
            onReload={reloadAnnouncements}
            readError={!!announcements.error}
            readRecoverySeq={readRecoverySeq}
            readOnly={readOnly}
            review={review}
          />
        ))}
        {announcements.data?.length === 0 &&
          !announcements.error &&
          !announcementsHidden && (
            <p className="muted">{t("admin.announcements.empty")}</p>
          )}
      </div>
    </div>
  );
}

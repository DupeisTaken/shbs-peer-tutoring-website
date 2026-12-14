"use client";
import {
  useSessionAccessDenied,
  useSessionPageScroll,
} from "~/app/_components/session-view-state";
import { QueuedApprovalNotice } from "~/app/_components/queued-approval-notice";
import { ProfileDialog } from "~/app/_components/profile-dialog";

import { useTranslations, useFormatter } from "next-intl";
import { useEffect, useId, useState } from "react";
import { useQueryClient } from "@tanstack/react-query";
import { getQueryKey } from "@trpc/react-query";
import { QueryFeedback } from "~/app/_components/ui/query-feedback";
import { StatePanel } from "~/app/_components/ui/patterns";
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

function AnnouncementCard({
  a,
  onChanged,
  readOnly,
  review,
}: {
  a: Announcement;
  onChanged: () => void;
  readOnly: boolean;
  review: ReturnType<typeof useActionReview>;
}) {
  const t = useTranslations();
  const format = useFormatter();
  const utils = api.useUtils();
  const [title, setTitle] = useState(a.title);
  const [body, setBody] = useState(a.body);
  const fieldId = useId();
  const { formRef, attempted, markAttempted, resetValidation } =
    useFormValidation<HTMLFormElement>();
  const update = api.admin.updateAnnouncement.useMutation({
    onSuccess: () => {
      resetValidation();
      onChanged();
    },
  });
  const del = api.admin.deleteAnnouncement.useMutation();

  const dirty = title !== a.title || body !== a.body;
  const titleInvalid = attempted && !title.trim();
  const bodyInvalid = attempted && !body.trim();
  const titleErrorId = `${fieldId}-title-error`;
  const bodyErrorId = `${fieldId}-body-error`;

  return (
    <form
      ref={formRef}
      noValidate
      className={`card space-y-3 p-4 ${a.active ? "" : "bg-slate-50"}`}
      onSubmit={(e) => {
        e.preventDefault();
        if (readOnly || !dirty || update.isPending) return;
        if (!title.trim() || !body.trim()) {
          markAttempted();
          return;
        }
        resetValidation();
        update.mutate({
          id: a.id,
          title: title.trim(),
          body: body.trim(),
        });
      }}
    >
      {/* Explicit sibling tracks align badges with the input rectangle, avoiding
       * auto-placement of a spanning label after reserved badge grid cells. */}
      <div>
        <div className="grid grid-cols-[minmax(0,1fr)_auto_auto] items-center gap-x-2 gap-y-1">
          {readOnly ? (
            <span className="flex-1 font-semibold text-slate-900">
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
                aria-invalid={titleInvalid || undefined}
                aria-describedby={titleInvalid ? titleErrorId : undefined}
                value={title}
                onChange={(e) => setTitle(e.target.value)}
              />
            </>
          )}
          {a.pinned && (
            <span
              className={`badge-slate ${readOnly ? "" : "col-start-2 row-start-3 lg:row-start-2"}`}
            >
              {t("admin.announcements.badge.pinned")}
            </span>
          )}
          <span
            className={`${a.active ? "badge-green" : "badge-slate"} ${readOnly ? "" : "col-start-3 row-start-3 lg:row-start-2"}`}
          >
            {a.active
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
        <p className="whitespace-pre-wrap text-slate-700">{a.body}</p>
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
              disabled={!dirty || update.isPending || review.blocked(a.id)}
            >
              {t("admin.announcements.card.save")}
            </button>
          )}
          {!readOnly && (
            <button
              type="button"
              className="btn-secondary btn-sm"
              disabled={update.isPending || review.blocked(a.id)}
              onClick={() => update.mutate({ id: a.id, pinned: !a.pinned })}
            >
              {a.pinned
                ? t("admin.announcements.card.unpin")
                : t("admin.announcements.card.pin")}
            </button>
          )}
          {!readOnly && (
            <button
              type="button"
              className="btn-secondary btn-sm"
              disabled={update.isPending || review.blocked(a.id)}
              onClick={() => update.mutate({ id: a.id, active: !a.active })}
            >
              {a.active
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
            disabled={review.blocked(a.id) || update.isPending}
            onClick={() =>
              review.open({
                key: a.id,
                title: t("admin.announcements.card.confirmDelete"),
                description: t("actionReview.announcementHelp"),
                details: <p>{a.title}</p>,
                confirmLabel: t("common.delete"),
                commit: () => del.mutateAsync({ id: a.id }),
                refresh: () =>
                  settleRefreshes([
                    () => invalidateAndReport(utils.admin.announcements),
                    () => invalidateIfPresent(utils.tutor?.myAnnouncements),
                  ]),
                approvalId: queuedApprovalId,
              })
            }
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
      {queuedApprovalId(update.error) ? (
        <QueuedApprovalNotice approvalId={queuedApprovalId(update.error)} />
      ) : (
        update.error && (
          <p role="alert" className="text-sm text-red-700">
            {update.error.message}
          </p>
        )
      )}
    </form>
  );
}

export default function AnnouncementsPage() {
  const t = useTranslations();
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
  const [audience, setAudience] = useState(defaultAnnouncementAudience);
  const recipientCount = selectAnnouncementRecipients(
    candidatesHidden ? [] : (candidates.data ?? []),
    audience,
  ).length;
  const invalidate = () =>
    settleRefreshes([
      () => utils.admin.announcements.invalidate(),
      ...(utils.tutor?.myAnnouncements
        ? [() => utils.tutor.myAnnouncements.invalidate()]
        : []),
    ]);

  const [title, setTitle] = useState("");
  const [body, setBody] = useState("");
  const [pinned, setPinned] = useState(false);
  const {
    formRef: createFormRef,
    attempted: createAttempted,
    markAttempted: markCreateAttempted,
    resetValidation: resetCreateValidation,
  } = useFormValidation<HTMLFormElement>();
  const create = api.admin.createAnnouncement.useMutation({
    onSuccess: async () => {
      setCreateOpen(false);
      setTitle("");
      setBody("");
      setPinned(false);
      setAudience(defaultAnnouncementAudience());
      resetCreateValidation();
      await invalidate();
    },
  });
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
              onClick={() => setCreateOpen(true)}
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
          onClose={() => {
            resetCreateValidation();
            setCreateOpen(false);
          }}
        >
          <form
            ref={createFormRef}
            noValidate
            className="space-y-3"
            onSubmit={(e) => {
              e.preventDefault();
              if (
                create.isPending ||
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
            {queuedApprovalId(create.error) ? (
              <QueuedApprovalNotice
                approvalId={queuedApprovalId(create.error)}
              />
            ) : (
              create.error && (
                <p role="alert" className="text-sm text-red-700">
                  {create.error.message}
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
            onRetry={() => void announcements.refetch()}
          />
        )}
        {(announcementsHidden ? [] : (announcements.data ?? [])).map((a) => (
          <AnnouncementCard
            key={a.id}
            a={a}
            onChanged={invalidate}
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

"use client";

import { useFormatter, useTranslations } from "next-intl";

import { Button } from "../ui/button";
import { InlineNotice } from "../ui/patterns";
import { SessionResponseDeadline } from "./response-deadline";
import {
  cohortLabel,
  exceptionCohort,
  type Agenda,
  type AgendaCohort,
  type Editor,
  type PlanningRequest,
  type Suggestion,
} from "./types";

export function DeadlineMissedNotices({
  notices,
  defaultTimeZone,
}: {
  notices: Agenda["notices"];
  defaultTimeZone: string;
}) {
  const t = useTranslations("sessionPlanning");
  const format = useFormatter();

  return (
    <>
      {notices
        .filter(
          (notice) =>
            notice.actionRequired && notice.event === "deadline_missed",
        )
        .map((notice) => {
          const context = notice.context;
          const timeZone = context.timeZone ?? defaultTimeZone;
          const noticeTime = (value: string) =>
            format.dateTime(new Date(value), {
              dateStyle: "medium",
              timeStyle: "short",
              timeZone,
            });
          return (
            <InlineNotice key={notice.id} tone="warning" announcement="alert">
              <p className="font-semibold">{t("deadlineMissedTitle")}</p>
              <p className="mt-1">{t("deadlineMissedHelp")}</p>
              <div className="mt-2 space-y-1">
                {context.subjectLabel && (
                  <p className="font-medium">{context.subjectLabel}</p>
                )}
                {context.originalStartsAt && (
                  <p>
                    {t("before")}:{" "}
                    <time dateTime={context.originalStartsAt}>
                      {noticeTime(context.originalStartsAt)}
                    </time>
                  </p>
                )}
                {context.startsAt && (
                  <p>
                    {t("proposed")}:{" "}
                    <time dateTime={context.startsAt}>
                      {noticeTime(context.startsAt)}
                    </time>
                    {context.endsAt && (
                      <>
                        {" "}
                        –{" "}
                        <time dateTime={context.endsAt}>
                          {format.dateTime(new Date(context.endsAt), {
                            hour: "2-digit",
                            minute: "2-digit",
                            timeZone,
                          })}
                        </time>
                      </>
                    )}
                  </p>
                )}
                <p className="text-xs">{t("zone", { timeZone })}</p>
              </div>
            </InlineNotice>
          );
        })}
    </>
  );
}

export function EssentialNoticesSection({
  notices,
  blocked,
  onRetryDelivery,
}: {
  notices: Agenda["notices"];
  blocked: boolean;
  onRetryDelivery: (noticeId: string) => void;
}) {
  const t = useTranslations("sessionPlanning");
  const pendingNotices = notices.filter((notice) => notice.status !== "SENT");
  if (!pendingNotices.length) return null;

  return (
    <section className="space-y-2" aria-label={t("essentialNotices")}>
      <h3 className="section-title">{t("essentialNotices")}</h3>
      {pendingNotices.map((notice) => (
        <InlineNotice
          key={notice.id}
          tone={notice.lastError ? "warning" : "info"}
          action={
            notice.lastError ||
            notice.status === "FAILED" ||
            notice.status === "BLOCKED" ? (
              <Button
                disabled={blocked}
                onClick={() => onRetryDelivery(notice.id)}
              >
                {t("retryDelivery")}
              </Button>
            ) : undefined
          }
        >
          {t(notice.lastError ? "noticeFailed" : "noticePending")}
        </InlineNotice>
      ))}
    </section>
  );
}

export function PlanningRequestsSection({
  headingId = "session-requests-title",
  heading,
  requests,
  cohorts,
  role,
  now,
  blocked,
  working,
  fetching,
  timeText,
  locationText,
  locationKnown,
  onRefetch,
  onBeginDecision,
  onOpenEditor,
}: {
  headingId?: string;
  heading?: string;
  requests: PlanningRequest[];
  cohorts: AgendaCohort[];
  role: "tutor" | "tutee";
  now: Date;
  blocked: boolean;
  working: boolean;
  fetching: boolean;
  timeText: (startsAt: Date, endsAt: Date) => string;
  locationText: (offer: { online: boolean; roomId: string | null }) => string;
  locationKnown: (offer: { online: boolean; roomId: string | null }) => boolean;
  onRefetch: () => void;
  onBeginDecision: (
    request: PlanningRequest,
    decision: "ACCEPT" | "REJECT" | "SPLIT" | "FORMALIZE_SPLIT",
  ) => void;
  onOpenEditor: (editor: Editor) => void;
}) {
  const t = useTranslations("sessionPlanning");
  if (!requests.length) return null;

  return (
    <section className="space-y-3" aria-labelledby={headingId}>
      <h3
        id={headingId}
        tabIndex={-1}
        className="section-title scroll-mt-6"
      >
        {heading ?? t("requests")}
      </h3>
      {requests.map((request) => {
        const offer = request.currentOffer;
        const response = offer?.myResponse;
        const cohort = cohorts.find((item) => item.id === request.cohortId);
        const canRespond =
          request.status === "PENDING" && response?.state === "PENDING";
        const canRequestSplit =
          request.status === "PENDING" &&
          request.kind !== "CANCEL" &&
          request.scope === "ALL" &&
          Boolean(offer?.canRequestSplit);
        return (
          <article
            key={request.id}
            id={`request-${request.id}`}
            tabIndex={-1}
            className="card scroll-mt-6 space-y-3 p-4 sm:p-5"
          >
            <div className="flex flex-wrap justify-between gap-2">
              <h4 className="font-semibold">
                {cohort
                  ? cohortLabel(cohort, t("scheduleUnavailable"))
                  : t("requests")}{" "}
                · {t(request.scope === "ALL" ? "all" : "one")}
              </h4>
              <span className="badge-slate">
                {t(`status.${request.status}`)}
              </span>
            </div>
            <p className="text-sm font-medium">
              {t(
                request.kind === "CANCEL"
                  ? "cancellationRequest"
                  : request.kind === "EXTRA"
                    ? "extra"
                    : "rescheduled",
              )}
            </p>
            <p className="muted text-sm">
              {t(
                request.kind === "CANCEL"
                  ? request.status === "PENDING"
                    ? "cancellationPendingHelp"
                    : "cancellationHelp"
                  : request.scope === "ALL"
                    ? "allFlow"
                    : "oneFlow",
              )}
            </p>
            {request.scope === "ONE" && request.kind !== "CANCEL" && (
              <p className="text-sm font-medium">
                {t(
                  `stage.${request.stage === 1 ? "A" : request.stage === 2 ? "B" : "C"}`,
                )}
              </p>
            )}
            {offer && (
              <>
                {request.kind !== "CANCEL" && offer.schoolClosed && (
                  <InlineNotice tone="warning">
                    {t("schoolClosedProposal")}
                  </InlineNotice>
                )}
                <p>
                  {t(
                    request.kind === "CANCEL" ? "sessionToCancel" : "proposed",
                  )}
                  : {timeText(offer.startsAt, offer.endsAt)}
                </p>
                <p>
                  {t("location")}: {locationText(offer)}
                </p>
                {!locationKnown(offer) && (
                  <Button disabled={working || fetching} onClick={onRefetch}>
                    {t("retry")}
                  </Button>
                )}
                {cohort && request.kind === "RESCHEDULE" && (
                  <p className="muted text-sm">
                    {t("before")}: {timeText(cohort.startsAt, cohort.endsAt)}
                  </p>
                )}
                <ul className="space-y-2" aria-label={t("responses")}>
                  {offer.responses.map((item) => (
                    <li key={item.actorKey} className="space-y-1">
                      <p className="text-sm">
                        {item.name} ·{" "}
                        {t(
                          item.acceptedBy === "TIMEOUT"
                            ? "status.AUTO_ACCEPTED"
                            : `status.${item.state}`,
                        )}
                      </p>
                      {request.status === "PENDING" &&
                        item.state === "PENDING" && (
                          <SessionResponseDeadline
                            deadline={item.deadline}
                            deliveredAt={item.deliveredAt}
                            cutoffAt={offer.cutoffAt}
                            now={now}
                            requiresExplicitAcceptance={
                              offer.requiresExplicitAcceptance
                            }
                          />
                        )}
                    </li>
                  ))}
                </ul>
              </>
            )}
            {(canRespond || canRequestSplit) && offer && (
              <div className="flex flex-wrap gap-2">
                {canRespond && (
                  <>
                    <Button
                      disabled={blocked}
                      onClick={() => onBeginDecision(request, "ACCEPT")}
                    >
                      {t(
                        request.kind === "CANCEL"
                          ? "acceptCancellation"
                          : "accept",
                      )}
                    </Button>
                    {offer.canReject && (
                      <Button
                        disabled={blocked || !cohort}
                        onClick={() => {
                          if (
                            request.kind === "CANCEL" ||
                            (request.scope === "ONE" && request.stage === 3)
                          )
                            onBeginDecision(request, "REJECT");
                          else if (cohort)
                            onOpenEditor({
                              mode: "alternative",
                              request,
                              cohort,
                            });
                        }}
                      >
                        {t(
                          request.kind === "CANCEL"
                            ? "declineCancellation"
                            : request.scope === "ONE" && request.stage === 3
                              ? "finalReject"
                              : "alternative",
                        )}
                      </Button>
                    )}
                  </>
                )}
                {canRequestSplit && (
                  <Button
                    disabled={blocked}
                    onClick={() => onBeginDecision(request, "SPLIT")}
                  >
                    {t("requestSeparate")}
                  </Button>
                )}
              </div>
            )}
            {request.status === "SPLIT_REQUESTED" && (
              <>
                <p className="muted text-sm">{t("splitHelp")}</p>
                {role === "tutor" && (
                  <Button
                    disabled={blocked}
                    onClick={() => onBeginDecision(request, "FORMALIZE_SPLIT")}
                  >
                    {t("formalizeSplit")}
                  </Button>
                )}
              </>
            )}
          </article>
        );
      })}
    </section>
  );
}

export type UsableSuggestion = {
  suggestion: Suggestion;
  cohort: AgendaCohort;
  pausedOnly: boolean | undefined;
};

export function getUsableSuggestions(
  suggestions: Suggestion[],
  cohorts: AgendaCohort[],
  now: Date,
): UsableSuggestion[] {
  return suggestions.flatMap((suggestion) => {
    const cohort = cohorts.find((item) => item.id === suggestion.cohortId);
    if (!cohort || cohort.unavailable) return [];
    if (cohort.status !== "SCHEDULED" && !cohort.canArrangeException) {
      return [];
    }
    if (new Date(cohort.startsAt).getTime() <= now.getTime()) {
      return [];
    }
    if (
      typeof suggestion.sourceVersion === "number" &&
      suggestion.sourceVersion !== cohort.version
    ) {
      return [];
    }
    const pausedOnly = cohort.pausedTutees?.some(
      (person) => person.id === suggestion.tuteeId,
    );
    if (
      !pausedOnly &&
      !cohort.tutees.some((person) => person.id === suggestion.tuteeId)
    )
      return [];
    return [{ suggestion, cohort, pausedOnly }];
  });
}

export function SuggestionsSection({
  headingId = "session-suggestions-title",
  usableSuggestions: providedUsableSuggestions,
  suggestions,
  cohorts,
  now,
  blocked,
  onOpenEditor,
}: {
  headingId?: string;
  usableSuggestions?: UsableSuggestion[];
  suggestions: Suggestion[];
  cohorts: AgendaCohort[];
  now: Date;
  blocked: boolean;
  onOpenEditor: (editor: Editor) => void;
}) {
  const t = useTranslations("sessionPlanning");
  const usableSuggestions =
    providedUsableSuggestions ?? getUsableSuggestions(suggestions, cohorts, now);
  if (!usableSuggestions.length) return null;

  return (
    <section className="space-y-3" aria-labelledby={headingId}>
      <h3
        id={headingId}
        tabIndex={-1}
        className="section-title scroll-mt-6"
      >
        {t("suggestions")}
      </h3>
      {usableSuggestions.map(({ suggestion, cohort, pausedOnly }) => (
        <article
          key={suggestion.id}
          className="card flex flex-wrap items-center justify-between gap-3 p-4"
        >
          <p>
            {cohortLabel(cohort, t("scheduleUnavailable"))} · {suggestion.date}{" "}
            · {String(Math.floor(suggestion.startMin / 60)).padStart(2, "0")}:
            {String(suggestion.startMin % 60).padStart(2, "0")}
          </p>
          <Button
            disabled={blocked}
            onClick={() =>
              onOpenEditor({
                mode: "propose",
                cohort: pausedOnly ? exceptionCohort(cohort) : cohort,
                pausedOnly,
                suggestion,
                kind: "RESCHEDULE",
              })
            }
          >
            {t("formalize")}
          </Button>
        </article>
      ))}
    </section>
  );
}

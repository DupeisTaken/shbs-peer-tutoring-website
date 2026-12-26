"use client";

import { useTranslations } from "next-intl";
import type { RouterOutputs } from "~/trpc/react";
import { EmailContent } from "./email-details";
import { ProfileDialog } from "./profile-dialog";
import { useReadOnly } from "./read-only";
import { TuteeAcademicCell } from "./tutee-academic-cell";
import { TuteeHistoryContent } from "./tutee-history";
import { participantNameLabel } from "./participant-name";
import { MessageIcon, PhoneIcon, WarningIcon } from "./icons";
import { contactPreferenceMissingPhone } from "~/lib/contact-preference";

/** One on-demand reader combines existing records without widening their audience.
 * Observers keep summary access; private query/mutation children never mount for them.
 */
export function TuteeDetailsDialog({
  row,
  onClose,
}: {
  row: RouterOutputs["admin"]["tutees"][number];
  onClose: () => void;
}) {
  const t = useTranslations("tuteeDetails");
  const roster = useTranslations("admin.tutees");
  const history = useTranslations("tuteeHistory");
  const account = useTranslations("accountProfile");
  const signupFields = useTranslations("signupFields");
  const requests = useTranslations("admin.requests");
  const readOnly = useReadOnly();
  const names = useTranslations("participantNames");
  const owner = row.owner ?? row.user;
  // Current overview/contact labels can use the existing owner handle; history below stays raw.
  const displayName = participantNameLabel(
    row.englishName,
    owner?.username,
    names("unnamed"),
  );
  const email = row.owner?.email ?? row.user?.email ?? row.email;
  const statusClass =
    row.status === "ACTIVE"
      ? "badge-green"
      : row.status === "PENDING"
        ? "badge-amber"
        : "badge-slate";

  return (
    <ProfileDialog title={t("title")} onClose={onClose} size="wide">
      <div className="min-w-0 space-y-5 text-left [overflow-wrap:anywhere] whitespace-normal">
        <p className="muted text-sm">{t(readOnly ? "summaryHelp" : "help")}</p>
        <div className="grid min-w-0 items-start gap-x-8 gap-y-4 sm:grid-cols-[minmax(0,1.25fr)_minmax(0,1fr)]">
          <section className="min-w-0 space-y-2.5">
            <h3 className="text-xs font-medium text-slate-500">
              {t("overview")}
            </h3>
            <div className="space-y-0.5">
              <div className="flex flex-wrap items-center gap-2">
                <p className="text-lg font-semibold text-slate-900">
                  {displayName}
                </p>
                <span className={statusClass}>
                  {roster(`status.${row.status}`)}
                </span>
              </div>
              {owner?.username && (
                <p className="muted text-sm" translate="no">
                  @{owner.username}
                </p>
              )}
            </div>
            <dl className="text-sm">
              <div>
                <dt className="muted mb-0.5 text-xs">
                  {history("gradeClass")}
                </dt>
                <dd>
                  <TuteeAcademicCell row={row} />
                </dd>
              </div>
            </dl>
            <p className="muted text-xs">
              {history("recordId", { id: row.id })}
            </p>
          </section>
          <section className="min-w-0 space-y-2.5">
            <h3 className="text-xs font-medium text-slate-500">
              {t("subjects")}
            </h3>
            <dl className="space-y-3 text-sm">
              <div>
                <dt className="muted mb-0.5 text-xs">
                  {roster("firstChoice")}
                </dt>
                <dd className="font-medium text-slate-900">
                  {row.firstChoice?.name ?? "—"}
                </dd>
              </div>
              <div>
                <dt className="muted mb-0.5 text-xs">
                  {roster("secondChoice")}
                </dt>
                <dd className="font-medium text-slate-900">
                  {row.secondChoice?.name ?? "—"}
                </dd>
              </div>
            </dl>
          </section>
        </div>
        {!readOnly && (
          <>
            <section className="min-w-0 space-y-4 border-t border-slate-200 pt-5">
              <h3 className="text-base font-semibold text-slate-900">
                {t("contact")}
              </h3>
              {email ? (
                <EmailContent
                  name={displayName}
                  email={email}
                  verifiedAt={owner?.emailVerifiedAt}
                  userId={owner?.id}
                  // Retained historical ownership permits contact reads, not current setup writes.
                  canSendSetup={!!row.user}
                  linked={!!owner}
                />
              ) : (
                <p className="muted text-sm">{account("noEmail")}</p>
              )}
              {(Boolean(row.phone?.trim()) ||
                Boolean(row.preferredContact?.trim())) && (
                <div className="space-y-3 border-t border-slate-100 pt-4">
                  <dl className="grid gap-x-8 gap-y-3 text-sm sm:grid-cols-[minmax(0,1.25fr)_minmax(0,1fr)]">
                    {row.phone?.trim() && (
                      <div className="min-w-0">
                        <dt className="mb-1 flex items-center gap-1.5 text-xs font-medium text-slate-500">
                          <PhoneIcon className="h-3.5 w-3.5 shrink-0 text-slate-500" />
                          <span>{signupFields("labels.phone")}</span>
                        </dt>
                        <dd className="font-medium break-words text-slate-900 tabular-nums">
                          {row.phone}
                        </dd>
                      </div>
                    )}
                    {row.preferredContact?.trim() && (
                      <div className="min-w-0">
                        <dt className="mb-1 flex items-center gap-1.5 text-xs font-medium text-slate-500">
                          <MessageIcon className="h-3.5 w-3.5 shrink-0 text-slate-500" />
                          <span>{signupFields("labels.preferredContact")}</span>
                        </dt>
                        <dd className="font-medium break-words text-slate-900">
                          {row.preferredContact}
                        </dd>
                      </div>
                    )}
                  </dl>
                  {!row.phone?.trim() &&
                    (row.contactMissingPhone ??
                      contactPreferenceMissingPhone(
                        row.preferredContact,
                        row.phone,
                      )) && (
                      <p className="flex items-start gap-1.5 text-xs font-medium text-amber-900">
                        <WarningIcon className="mt-px h-3.5 w-3.5 shrink-0 text-amber-700" />
                        <span className="min-w-0">
                          {requests("missingPhoneHint")}
                        </span>
                      </p>
                    )}
                </div>
              )}
            </section>
            <section className="min-w-0 space-y-4 border-t border-slate-200 pt-5">
              <h3 className="text-base font-semibold text-slate-900">
                {history("details")}
              </h3>
              <TuteeHistoryContent key={row.id} tuteeId={row.id} />
            </section>
          </>
        )}
      </div>
    </ProfileDialog>
  );
}

"use client";

import { useLocale, useTranslations } from "next-intl";
import { RoomAllocationStatus } from "~/app/_components/room-allocation-status";
import { SortHeader, type Sort } from "~/app/_components/sortable";
import type { ReviewedAction } from "~/app/_components/ui/action-review";
import { Button, ChoiceButton } from "~/app/_components/ui/button";
import {
  FilterToolbar,
  InlineNotice,
  StatePanel,
} from "~/app/_components/ui/patterns";
import {
  SummaryTable,
  TableAction,
  TableActions,
  TableDetails,
} from "~/app/_components/ui/summary-table";
import { DEFAULT_TIME_ZONE } from "~/i18n/config";
import { queuedApprovalId } from "~/lib/approval-outcome";
import { INTERVENTION_REVIEW_DELAY_MS } from "~/lib/confirmation-timing";
import {
  pairingScheduleSortValue,
  pairingScheduleText,
} from "~/lib/pairing-schedule";
import { programDateKey } from "~/lib/program-time";
import {
  PAIRING_FILTERS,
  buildUnassignedRooms,
  filterAndSortPairingEntries,
  formatCalendarDate,
  formatPersonName,
  getGroupSubjects,
  type PairingFilter,
  type PairingPlan,
  type PairingRow,
  type PersonLike,
} from "./pairing-helpers";
import { PairingRoomSummary } from "./room-summary";

export type PairingsTableProps = {
  pairings: readonly PairingRow[] | undefined;
  plan: PairingPlan;
  sort: Sort;
  pairingFilter: PairingFilter;
  onSelectFilter: (filter: PairingFilter) => void;
  readOnly: boolean;
  readBlocked: boolean;
  working: boolean;
  refreshFailed: boolean;
  locked: boolean;
  openReview: (action: ReviewedAction) => void;
  isReviewBlocked: (key: string) => boolean;
  onEditPairing: (pairing: PairingRow) => void;
  onRetryRoom: (input: {
    id: string;
    expectedRoomVersion: number;
  }) => Promise<unknown>;
  onDeletePairing: (input: {
    id: string;
    reason?: string;
  }) => Promise<unknown>;
  onAutoAssignRooms: (input: {
    targets: { id: string; expectedRoomVersion: number }[];
  }) => Promise<{ assigned: number; unassigned: number; total: number }>;
  onRefresh: () => Promise<boolean>;
};

export function PairingsTable({
  pairings,
  plan,
  sort,
  pairingFilter,
  onSelectFilter,
  readOnly,
  readBlocked,
  working,
  refreshFailed,
  locked,
  openReview,
  isReviewBlocked,
  onEditPairing,
  onRetryRoom,
  onDeletePairing,
  onAutoAssignRooms,
  onRefresh,
}: PairingsTableProps) {
  const t = useTranslations();
  const a = useTranslations("roomAllocation");
  const locale = useLocale();
  const personName = (person: PersonLike | undefined, missingId?: string) =>
    formatPersonName(person, t("participantNames.unnamed"), missingId);

  const allPairings = pairings ?? [];
  const { groupByPairingId, pairingsById, planEntries } = plan;
  const { needsRoomReservations, unassignedRooms, unassignedReservations } =
    buildUnassignedRooms(allPairings);
  const { entries, sortedEntries } = filterAndSortPairingEntries({
    planEntries,
    pairingsById,
    pairingFilter,
    sort,
    locale,
    personName,
  });
  const groupOf = (pairingId: string) => groupByPairingId.get(pairingId);
  const groupReference = (groupId: string) =>
    t("pairingGroups.reference", { id: groupId });

  const renderPairingActions = (p: PairingRow) => {
    const subjects = getGroupSubjects(allPairings, p);
    return (
      <TableActions>
        <TableDetails title={`${personName(p.tutor)} · ${p.subject}`}>
          {groupOf(p.id) &&
            (() => {
              const entry = groupOf(p.id)!;
              const roster = [
                ...new Map(
                  entry.pairings.flatMap((member) =>
                    member.tutees.map(
                      (student) => [student.tuteeId, student] as const,
                    ),
                  ),
                ).values(),
              ];
              return (
                <section className="space-y-3 rounded-lg border border-slate-200 p-3">
                  <h3 className="font-semibold break-all">
                    {groupReference(entry.groupId!)}
                  </h3>
                  <p>
                    {t(
                      `pairingGroups.status.${entry.groupStatus ?? "needsRepair"}`,
                    )}
                  </p>
                  {entry.groupStatus === "needsRepair" && (
                    <InlineNotice tone="warning">
                      {t("pairingGroups.needsRepair")}
                    </InlineNotice>
                  )}
                  <dl className="space-y-2 text-sm">
                    <div>
                      <dt className="label">{t("pairingGroups.primary")}</dt>
                      <dd>{entry.primary.subject}</dd>
                    </div>
                    <div>
                      <dt className="label">{t("pairingGroups.members")}</dt>
                      <dd>
                        {[
                          ...new Set(
                            entry.pairings.map((member) => member.subject),
                          ),
                        ].join(" + ")}
                      </dd>
                    </div>
                  </dl>
                  <h4 className="font-medium">
                    {t("pairingGroups.combinedRoster")}
                  </h4>
                  <ul className="space-y-2 text-sm">
                    {roster.map((student) => (
                      <li key={student.tuteeId}>
                        <p>{personName(student.tutee)}</p>
                        <p className="muted">
                          {entry.pairings
                            .filter((member) =>
                              member.tutees.some(
                                (item) => item.tuteeId === student.tuteeId,
                              ),
                            )
                            .map((member) => member.subject)
                            .filter(
                              (subject, index, all) =>
                                all.indexOf(subject) === index,
                            )
                            .join(", ")}
                        </p>
                      </li>
                    ))}
                  </ul>
                </section>
              );
            })()}
          <dl className="space-y-3">
            <div>
              <dt className="label">{t("admin.pairings.colWhen")}</dt>
              <dd>
                {pairingScheduleText(p, t("scheduling.awaiting"), locale)}
                {p.scheduleConfirmed &&
                  p.scheduleEffectiveFrom &&
                  p.scheduleEffectiveFrom >
                    programDateKey(new Date(), DEFAULT_TIME_ZONE) && (
                    <span className="mt-0.5 block text-xs text-slate-600">
                      {t("scheduling.takesEffectOn", {
                        date: formatCalendarDate(
                          p.scheduleEffectiveFrom,
                          locale,
                        ),
                      })}
                    </span>
                  )}
              </dd>
            </div>
            <div>
              <dt className="label">{t("admin.pairings.colSlot")}</dt>
              <dd>{p.timeSlot?.label ?? "—"}</dd>
            </div>
            <div>
              <dt className="label">{t("admin.pairings.colRoom")}</dt>
              <dd>
                <RoomAllocationStatus pairing={p} />
              </dd>
            </div>
          </dl>
          <h3 className="font-semibold">{t("admin.pairings.colTutees")}</h3>
          <ul className="list-inside list-disc">
            {p.tutees.map((entry) => (
              <li key={entry.tuteeId}>{personName(entry.tutee)}</li>
            ))}
          </ul>
        </TableDetails>
        {!readOnly && (
          <>
            <TableAction
              aria-label={`${t("admin.pairings.edit")}: ${personName(p.tutor)} · ${p.subject}`}
              disabled={locked}
              onClick={() => onEditPairing(p)}
            >
              {t("admin.pairings.edit")}
            </TableAction>
            {p.roomNeedsAssignment && (
              <TableAction
                disabled={
                  readBlocked ||
                  working ||
                  refreshFailed ||
                  isReviewBlocked("room:" + p.id)
                }
                onClick={() =>
                  openReview({
                    key: "room:" + p.id,
                    title: a("retryAllocation"),
                    description: a("retryHelp"),
                    confirmLabel: a("retryAllocation"),
                    confirmVariant: "primary",
                    details: (
                      <p>
                        {personName(p.tutor)} · {p.subject}
                        {subjects && (
                          <span className="mt-2 block">
                            {a("groupScope", { subjects })}
                          </span>
                        )}
                      </p>
                    ),
                    commit: () =>
                      onRetryRoom({
                        id: p.id,
                        expectedRoomVersion: p.roomVersion,
                      }),
                    refresh: async () => {
                      if (!(await onRefresh()))
                        throw new Error(a("readFailed"));
                    },
                    approvalId: queuedApprovalId,
                    repeatAfterRefresh: true,
                  })
                }
              >
                {a("retryAllocation")}
              </TableAction>
            )}
            <TableAction
              variant="danger"
              disabled={
                readBlocked || isReviewBlocked(p.id) || working || refreshFailed
              }
              onClick={() =>
                openReview({
                  key: p.id,
                  title: t("actionReview.pairingTitle"),
                  description: t("actionReview.pairingHelp"),
                  confirmLabel: t("admin.pairings.delete"),
                  confirmDelayMs: INTERVENTION_REVIEW_DELAY_MS,
                  reason: {
                    label: t("actionReview.reasonLabel"),
                    placeholder: t("actionReview.reasonPlaceholder"),
                    required: true,
                  },
                  details: (
                    <p>
                      {personName(p.tutor)} · {p.subject}
                      <br />
                      {p.tutees
                        .map((entry) => personName(entry.tutee))
                        .join(", ")}
                    </p>
                  ),
                  commit: (reason) => onDeletePairing({ id: p.id, reason }),
                  refresh: async () => {
                    if (!(await onRefresh())) throw new Error(a("readFailed"));
                  },
                  approvalId: queuedApprovalId,
                })
              }
            >
              {t("admin.pairings.delete")}
            </TableAction>
          </>
        )}
      </TableActions>
    );
  };

  return (
    <>
      <FilterToolbar
        label={a("filter")}
        summary={a("summaryLegend")}
        actions={
          <>
            {!readOnly && (
              <Button
                size="compact"
                disabled={
                  readBlocked ||
                  working ||
                  refreshFailed ||
                  isReviewBlocked("room:all") ||
                  !unassignedRooms.length ||
                  unassignedRooms.length > 500
                }
                onClick={() =>
                  openReview({
                    key: "room:all",
                    title: a("autoAssignAll"),
                    description: a("autoAssignHelp"),
                    confirmLabel: a("autoAssignAll"),
                    confirmVariant: "primary",
                    details: (
                      <div className="space-y-3">
                        <p>
                          {a("autoAssignCount", {
                            count: unassignedReservations.size,
                          })}
                        </p>
                        <ul className="max-h-60 list-inside list-disc space-y-3 overflow-y-auto">
                          {[...unassignedReservations].map(([key, members]) => (
                            <li key={key}>
                              {personName(members[0]!.tutor)} ·{" "}
                              {members.map((p) => p.subject).join(" / ")}
                              <span className="block text-sm text-slate-600">
                                {pairingScheduleText(
                                  members[0]!,
                                  t("scheduling.awaiting"),
                                  locale,
                                )}
                              </span>
                            </li>
                          ))}
                        </ul>
                      </div>
                    ),
                    commit: async () => {
                      const result = await onAutoAssignRooms({
                        targets: unassignedRooms.map((p) => ({
                          id: p.id,
                          expectedRoomVersion: p.roomVersion,
                        })),
                      });
                      return a("autoAssignResult", result);
                    },
                    renderResult: (result) =>
                      typeof result === "string" ? <p>{result}</p> : null,
                    refresh: async () => {
                      if (!(await onRefresh()))
                        throw new Error(a("readFailed"));
                    },
                    approvalId: queuedApprovalId,
                    repeatAfterRefresh: true,
                  })
                }
              >
                {a("autoAssignAll")}
              </Button>
            )}
            <Button
              size="compact"
              disabled={working}
              onClick={() => void onRefresh()}
            >
              {a("refresh")}
            </Button>
          </>
        }
      >
        {PAIRING_FILTERS.map((filter) => (
          <ChoiceButton
            key={filter}
            selected={pairingFilter === filter}
            onClick={() => onSelectFilter(filter)}
          >
            {filter === "needsRoom"
              ? a("needsRoomReservations", { count: needsRoomReservations })
              : a(filter)}
          </ChoiceButton>
        ))}
      </FilterToolbar>
      {!readOnly && unassignedRooms.length > 500 && (
        <InlineNotice tone="warning">{a("autoAssignLimit")}</InlineNotice>
      )}
      {pairings && entries.length === 0 && (
        <StatePanel kind="empty" title={a("empty")} />
      )}
      {/* Pairing-level facts stay in the summary. Allocation intent belongs in
          details; tutor-wide workload advice stays beside assignment decisions. */}
      <div className="card overflow-hidden">
        <SummaryTable label={t("admin.pairings.title")}>
          <thead>
            <tr>
              <SortHeader sort={sort} sortKey="tutor">
                {t("admin.pairings.colTutor")}
              </SortHeader>
              <SortHeader sort={sort} sortKey="subject">
                {t("admin.pairings.colSubject")}
              </SortHeader>
              <SortHeader sort={sort} sortKey="when">
                {t("admin.pairings.colWhen")}
              </SortHeader>
              <SortHeader sort={sort} sortKey="room">
                {t("admin.pairings.colRoom")}
              </SortHeader>
              <SortHeader
                sort={sort}
                sortKey="tutees"
                className="whitespace-nowrap"
              >
                {t("admin.pairings.colTutees")}
              </SortHeader>
              <th scope="col" className="table-actions-heading">
                {t("tablePatterns.actions")}
              </th>
            </tr>
          </thead>
          {sortedEntries.map((entry) => (
            <tbody
              key={entry.id}
              data-pairing-group={entry.groupId ?? undefined}
              className="border-b border-slate-100 last:border-b-0"
            >
              {/* Keep saved members adjacent, but repeat each member's own facts
                    so its trailing actions always have a complete row context. */}
              {entry.pairings.map((p) => (
                <tr
                  key={p.id}
                  id={p.id}
                  className="scroll-mt-24 target:bg-amber-50 target:outline-2 target:outline-amber-600"
                >
                  <td className="font-medium text-slate-900">
                    {personName(p.tutor)}
                  </td>
                  <td>{p.subject}</td>
                  <td data-sort-value={pairingScheduleSortValue(p)}>
                    {pairingScheduleText(p, t("scheduling.awaiting"), locale)}
                    {p.scheduleConfirmed &&
                      p.scheduleEffectiveFrom &&
                      p.scheduleEffectiveFrom >
                        programDateKey(new Date(), DEFAULT_TIME_ZONE) && (
                        <span className="mt-0.5 block text-xs text-slate-600">
                          {t("scheduling.takesEffectOn", {
                            date: formatCalendarDate(
                              p.scheduleEffectiveFrom,
                              locale,
                            ),
                          })}
                        </span>
                      )}
                  </td>
                  <td
                    data-sort-value={
                      p.scheduleConfirmed ? (p.room?.name ?? "") : ""
                    }
                  >
                    <PairingRoomSummary pairing={p} />
                  </td>
                  <td>
                    {p.tutees.length ? (
                      <ul className="space-y-1">
                        {p.tutees.map((student) => (
                          <li key={student.tuteeId}>
                            {personName(student.tutee)}
                          </li>
                        ))}
                      </ul>
                    ) : (
                      "—"
                    )}
                  </td>
                  {renderPairingActions(p)}
                </tr>
              ))}
            </tbody>
          ))}
        </SummaryTable>
      </div>
    </>
  );
}

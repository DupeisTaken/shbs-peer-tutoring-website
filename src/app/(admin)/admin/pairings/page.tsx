"use client";

import { useEffect, useRef, useState, type SetStateAction } from "react";
import { useTranslations } from "next-intl";
import {
  AssignmentWorkloadFeedback,
  WorkloadAssignmentConfirmation,
  useAssignmentWorkloads,
} from "~/app/_components/assignment-workload";
import { CreationRiskDialog } from "~/app/_components/creation-risk-dialog";
import { ProfileDialog } from "~/app/_components/profile-dialog";
import { useReadOnly } from "~/app/_components/read-only";
import { RoomGrid } from "~/app/_components/room-grid";
import { useSort } from "~/app/_components/sortable";
import { useActionReview } from "~/app/_components/ui/action-review";
import { Button } from "~/app/_components/ui/button";
import { InlineNotice, StatePanel } from "~/app/_components/ui/patterns";
import { QueryFeedback } from "~/app/_components/ui/query-feedback";
import { queuedApprovalId } from "~/lib/approval-outcome";
import { INTERVENTION_REVIEW_DELAY_MS } from "~/lib/confirmation-timing";
import { PairingEditorForm, PairingSaveNotices } from "./pairing-editor-form";
import {
  EMPTY_PAIRING_FORM,
  assignmentKey,
  buildPairingPlan,
  derivePairingEditorContext,
  loadPairingForm,
  type PairingForm,
} from "./pairing-helpers";
import { PairingsTable } from "./pairings-table";
import { usePairingsData } from "./use-pairings-data";

export default function PairingsPage() {
  const t = useTranslations();
  const a = useTranslations("roomAllocation");
  const sort = useSort();

  const readOnly = useReadOnly();
  const workloadText = useTranslations("tutorWorkload");
  const workloads = useAssignmentWorkloads(!readOnly);
  const data = usePairingsData();
  const {
    pairings,
    tutors,
    subjects,
    tutees,
    rooms,
    timeSlots,
    authorizationDenied,
    denied,
    hasData,
    readErrors,
    readBlocked,
    anyFetching,
    section,
    retry,
    mutations,
  } = data;

  const review = useActionReview();
  const revokeReview = review.revoke;
  // Concealing a denied page must also release its captured private evidence.
  // The shared controller retains admitted writes and accepted replay guards.
  useEffect(() => {
    if (denied || authorizationDenied || readOnly) revokeReview();
  }, [denied, authorizationDenied, readOnly, revokeReview]);

  // Creation and row editing have independent owners: opening an edit cannot overwrite a draft.
  const [createDraft, setCreateDraft] = useState<PairingForm>(EMPTY_PAIRING_FORM);
  const [editDraft, setEditDraft] = useState<PairingForm | null>(null);
  const [createOpen, setCreateOpen] = useState(false);
  const [createReason, setCreateReason] = useState("");
  const [creationRiskOpen, setCreationRiskOpen] = useState(false);
  const [tuteeSearch, setTuteeSearch] = useState("");
  const form = editDraft ?? createDraft;
  const setForm = (next: SetStateAction<PairingForm>) => {
    if (editDraft)
      setEditDraft((current) =>
        typeof next === "function" ? next(current!) : next,
      );
    else setCreateDraft(next);
  };
  const [confirming, setConfirming] = useState(false);

  const [working, setWorking] = useState(false);
  const [writing, setWriting] = useState(false);
  const [completed, setCompleted] = useState<{
    outcome?: string;
    queued?: string;
  } | null>(null);
  const [refreshFailed, setRefreshFailed] = useState(false);
  const [writeError, setWriteError] = useState<string>();
  const admitted = useRef(false);
  // A transport failure may hide a committed create; retain its receipt key
  // until an explicit new draft so retry cannot create a second pairing.
  const [createKey, setCreateKey] = useState(() => crypto.randomUUID());

  const refresh = async () => {
    setWorking(true);
    setRefreshFailed(false);
    try {
      await data.refreshQueries();
      return true;
    } catch {
      setRefreshFailed(true);
      return false;
    } finally {
      setWorking(false);
    }
  };

  const locked =
    readBlocked ||
    working ||
    !!completed ||
    refreshFailed ||
    !!pairings.error ||
    !!rooms.error ||
    !!timeSlots.error;

  const allPairings = pairings.data ?? [];
  const plan = buildPairingPlan(allPairings);
  const editing = editDraft !== null;
  const editorContext = derivePairingEditorContext({
    form,
    pairings: allPairings,
    subjects: subjects.data ?? [],
    timeSlots: timeSlots.data ?? [],
    tutees: tutees.data ?? [],
    workloadsTermId: workloads.data?.termId,
    groupByPairingId: plan.groupByPairingId,
    createKey,
  });
  const { roomOnly, base, payload } = editorContext;

  const reloadDraft = async () => {
    if (working || !form.id) return;
    setWorking(true);
    try {
      const result = await pairings.refetch({ throwOnError: true });
      const row = result.data?.find((p) => p.id === form.id);
      if (!row) throw new Error(a("readFailed"));
      setForm(loadPairingForm(row));
      setWriteError(undefined);
      admitted.current = false;
    } catch (error) {
      setWriteError(error instanceof Error ? error.message : String(error));
    } finally {
      setWorking(false);
    }
  };

  const resetEditor = () => {
    setConfirming(false);
    if (editDraft) setEditDraft(null);
    else {
      setCreateDraft(EMPTY_PAIRING_FORM);
      setCreateReason("");
      setCreateOpen(false);
      setCreateKey(crypto.randomUUID());
    }
    setCompleted(null);
    setWriteError(undefined);
    admitted.current = false;
  };

  const set = <K extends keyof PairingForm>(k: K, v: PairingForm[K]) => {
    setConfirming(false);
    setForm((f) => ({ ...f, [k]: v }));
  };

  const submit = async (overrideTicket?: string, prepared = false) => {
    // A background reference read cannot revoke an already prepared domain review.
    // New room-only saves stay read-gated; current authority, duplicate admission
    // and accepted-write synchronization locks apply to both paths.
    const preparedReview = prepared && confirming;
    if (
      readOnly ||
      denied ||
      authorizationDenied ||
      admitted.current ||
      working ||
      !!completed ||
      refreshFailed ||
      (!preparedReview && locked) ||
      (form.id && (!roomOnly || form.roomMode === "LEGACY"))
    )
      return;
    admitted.current = true;
    setWorking(true);
    setWriting(true);
    setWriteError(undefined);
    try {
      const result =
        roomOnly && form.id && form.roomMode !== "LEGACY"
          ? await mutations.setRoom.mutateAsync({
              id: form.id,
              roomMode: form.roomMode,
              roomId: form.roomMode === "FIXED" ? form.roomId : null,
              expectedRoomVersion: form.expectedRoomVersion!,
              releaseRoomToAuto: form.releaseRoomToAuto,
            })
          : await mutations.create.mutateAsync({
              ...base,
              overrideTicket,
              reason: createReason.trim(),
            });
      setCompleted({ outcome: result.roomOutcome });
      setConfirming(false);
      await refresh();
    } catch (error) {
      const queued = queuedApprovalId(error);
      if (queued) {
        setCompleted({ queued });
        setConfirming(false);
        await refresh();
      } else {
        setWriteError(error instanceof Error ? error.message : String(error));
        admitted.current = false;
        throw error; // Timed review may retry the same failed write; accepted outcomes never replay.
      }
    } finally {
      setWriting(false);
      setWorking(false);
    }
  };

  const readFeedback = (
    <QueryFeedback
      hasData={hasData}
      loading={!hasData}
      error={readErrors.length > 0}
      retrying={anyFetching}
      loadingTitle={t("managementRecovery.loading", { section })}
      errorTitle={t(
        hasData
          ? "managementRecovery.refreshFailed"
          : "managementRecovery.loadFailed",
        { section },
      )}
      retryLabel={t("managementRecovery.retry", { section })}
      onRetry={retry}
    />
  );

  const saveNotices = (
    <PairingSaveNotices
      completed={completed}
      refreshFailed={refreshFailed}
      hasReadError={Boolean(pairings.error ?? rooms.error ?? timeSlots.error)}
      working={working}
      onRefresh={() => void refresh()}
    />
  );

  if (denied || authorizationDenied)
    return (
      <div className="space-y-6">
        <h1 className="page-title">{t("admin.pairings.title")}</h1>
        <StatePanel
          kind="denied"
          title={t("managementRecovery.denied", {
            section: t("admin.pairings.title"),
          })}
          action={
            <Button size="compact" disabled={anyFetching} onClick={retry}>
              {t("managementRecovery.retry", {
                section: t("admin.pairings.title"),
              })}
            </Button>
          }
        />
      </div>
    );

  return (
    <div className="space-y-6">
      <div className="flex flex-wrap items-center justify-between gap-3">
        <h1 className="page-title">{t("admin.pairings.title")}</h1>
        {!readOnly && hasData && (
          <Button
            variant="secondary"
            aria-haspopup="dialog"
            disabled={working || refreshFailed || readBlocked}
            onClick={() => {
              if (working || refreshFailed || readBlocked) return;
              if (completed) resetEditor();
              setCreationRiskOpen(true);
            }}
          >
            {t("admin.pairings.newPairing")}
          </Button>
        )}
      </div>
      {readFeedback}
      {!editing && !createOpen && saveNotices}
      {!readOnly && (
        <>
          <p className="muted text-sm">{workloadText("staffHelp")}</p>
          <AssignmentWorkloadFeedback />
        </>
      )}

      {/* Entry consent never replaces the assignment review or its server ticket. */}
      {!readOnly && hasData && creationRiskOpen && (
        <CreationRiskDialog
          kind="pairing"
          continueDisabled={locked}
          onCancel={() => setCreationRiskOpen(false)}
          onContinue={() => {
            if (locked) return false;
            setCreationRiskOpen(false);
            setCreateOpen(true);
          }}
        />
      )}

      {/* Slot × room schedule grid */}
      <section>
        <h2 className="section-title mb-2">
          {t("admin.pairings.roomSchedule")}
        </h2>
        {rooms.data !== undefined &&
          timeSlots.data !== undefined &&
          pairings.data !== undefined && (
            <RoomGrid
              catalogReady={hasData}
              viewEnabled={!denied && !authorizationDenied}
              viewScope={[
                ...new Set(allPairings.map((pairing) => pairing.termId)),
              ]
                .sort()
                .join(",")}
              rooms={(rooms.data ?? []).map((r) => ({
                id: r.id,
                name: r.name,
                restrictToAllowedSlots: r.restrictToAllowedSlots,
                allowedSlots: r.allowedSlots,
              }))}
              slots={(timeSlots.data ?? []).filter((s) => s.active)}
              pairings={allPairings}
              blocks={(rooms.data ?? []).flatMap((r) => r.unavailabilities)}
            />
          )}
      </section>

      {!readOnly && hasData && (editing || createOpen) && (
        <ProfileDialog
          title={t(
            editing
              ? "admin.pairings.editPairing"
              : "admin.pairings.newPairing",
          )}
          size="wide"
          tone={!editing || !roomOnly ? "warning" : "default"}
          pending={writing || review.busy}
          onClose={() => {
            if (writing || confirming || review.busy) return;
            if (completed && !refreshFailed) {
              resetEditor();
              return;
            }
            if (editing) setEditDraft(null);
            else setCreateOpen(false);
          }}
        >
          {editing && (
            <div className="mb-3">
              <InlineNotice tone="warning">
                {t("admin.interventions.staffPairingNotice")}
              </InlineNotice>
            </div>
          )}
          {readFeedback}
          {saveNotices}
          <PairingEditorForm
            editing={editing}
            locked={locked}
            readBlocked={readBlocked}
            form={form}
            setField={set}
            roomOnly={roomOnly}
            retainsAssignment={editorContext.retainsAssignment}
            selectedSubject={editorContext.selectedSubject}
            originalPairing={editorContext.originalPairing}
            groupSubjectsText={editorContext.groupSubjectsText}
            subjects={subjects.data ?? []}
            tutors={tutors.data ?? []}
            rooms={rooms.data ?? []}
            activeSlots={editorContext.activeSlots}
            tutees={tutees.data ?? []}
            tuteeSearch={tuteeSearch}
            onTuteeSearchChange={setTuteeSearch}
            createReason={createReason}
            onCreateReasonChange={setCreateReason}
            error={writeError}
            onSubmit={() => {
              if (roomOnly && form.roomMode !== "LEGACY")
                void submit().catch(() => undefined);
              else setConfirming(true);
            }}
          />
          {writeError && !completed && editing && (
            <Button disabled={working} onClick={() => void reloadDraft()}>
              {a("reload")}
            </Button>
          )}
        </ProfileDialog>
      )}

      {confirming && (
        <WorkloadAssignmentConfirmation
          operation={editing ? "admin.updatePairing" : "admin.createPairing"}
          payload={payload}
          onConfirm={async (ticket) => {
            if (editing) {
              setConfirming(false);
              let ticketLive = Boolean(ticket);
              const cancelLiveTicket = () => {
                if (!ticket || !ticketLive) return;
                ticketLive = false;
                mutations.cancelAssignment.mutate({ ticket });
              };
              const captured = {
                ...base,
                id: form.id!,
                expectedRoomVersion: form.expectedRoomVersion,
                roomId:
                  form.roomMode === "LEGACY"
                    ? undefined
                    : form.roomMode === "FIXED"
                      ? form.roomId || null
                      : null,
                overrideTicket: ticket,
              };
              review.open({
                key: `pairing-override:${form.id}:${form.expectedRoomVersion ?? "none"}:${assignmentKey(form)}:${form.roomMode}:${form.roomId}`,
                title: t("admin.interventions.confirmPairingOverrideTitle"),
                description: t("admin.interventions.confirmPairingOverride"),
                confirmLabel: t("admin.pairings.saveChanges"),
                confirmVariant: "primary",
                tone: "warning",
                confirmDelayMs: INTERVENTION_REVIEW_DELAY_MS,
                allowRetry: !ticket,
                onCancel: cancelLiveTicket,
                reason: {
                  label: t("actionReview.reasonLabel"),
                  placeholder: t("actionReview.reasonPlaceholder"),
                  required: true,
                },
                commit: async (reason) => {
                  if (
                    readOnly ||
                    denied ||
                    authorizationDenied ||
                    admitted.current ||
                    working ||
                    !!completed ||
                    refreshFailed
                  ) {
                    throw new Error(t("actionReview.failed"));
                  }
                  if (ticket && !ticketLive) {
                    throw new Error(
                      t("assignmentQualification.confirmationExpired"),
                    );
                  }
                  admitted.current = true;
                  setWorking(true);
                  setWriting(true);
                  setWriteError(undefined);
                  try {
                    const result = await mutations.update.mutateAsync({
                      ...captured,
                      reason,
                    });
                    ticketLive = false;
                    setCompleted({ outcome: result.roomOutcome });
                    return result.roomOutcome;
                  } catch (err) {
                    const queued = queuedApprovalId(err);
                    if (queued) {
                      ticketLive = false;
                      setCompleted({ queued });
                    } else {
                      admitted.current = false;
                      cancelLiveTicket();
                    }
                    throw err;
                  } finally {
                    setWriting(false);
                    setWorking(false);
                  }
                },
                renderResult: (outcome) =>
                  typeof outcome === "string" ? (
                    <p>{a(`outcome.${outcome}`)}</p>
                  ) : null,
                refresh: async () => {
                  if (!(await refresh())) throw new Error(a("readFailed"));
                },
                approvalId: queuedApprovalId,
                repeatAfterRefresh: true,
              });
              return;
            }
            return submit(ticket, true);
          }}
          onCancel={() => setConfirming(false)}
          busy={working}
          error={writeError}
          tutorId={form.tutorId}
          proposals={editorContext.proposals}
        />
      )}

      <PairingsTable
        pairings={pairings.data}
        plan={plan}
        sort={sort}
        pairingFilter={data.pairingFilter}
        onSelectFilter={data.selectPairingFilter}
        readOnly={readOnly}
        readBlocked={readBlocked}
        working={working}
        refreshFailed={refreshFailed}
        locked={locked}
        openReview={review.open}
        isReviewBlocked={review.blocked}
        onEditPairing={(p) => {
          setConfirming(false);
          setEditDraft(loadPairingForm(p));
        }}
        onRetryRoom={(input) => mutations.retryRoom.mutateAsync(input)}
        onDeletePairing={(input) => mutations.del.mutateAsync(input)}
        onAutoAssignRooms={(input) =>
          mutations.autoAssignRooms.mutateAsync(input)
        }
        onRefresh={refresh}
      />
      {!readOnly && review.dialog}
    </div>
  );
}

"use client";

import { useEffect, useLayoutEffect, useRef, useState } from "react";
import { useTranslations } from "next-intl";
import { useQueryClient } from "@tanstack/react-query";
import { getQueryKey } from "@trpc/react-query";

import { api } from "~/trpc/react";
import { AcademicError } from "~/app/_components/academic-error";
import { QueuedApprovalNotice } from "~/app/_components/queued-approval-notice";
import { useReadOnly } from "~/app/_components/read-only";
import { useSessionAccessDenied } from "~/app/_components/session-view-state";
import { Button } from "~/app/_components/ui/button";
import { InlineNotice, StatePanel } from "~/app/_components/ui/patterns";
import { QueryFeedback } from "~/app/_components/ui/query-feedback";
import { StatusToast } from "~/app/_components/ui/top-toast";
import { queuedApprovalId } from "~/lib/approval-outcome";

/**
 * Reorderable crew room patrol sequence, mounted under Configuration -> Rooms when
 * the optional CREW module is enabled. Preserves local unsaved reordering across
 * background refetches and prevents duplicate concurrent submissions.
 */
export function PatrolOrderSection() {
  const t = useTranslations();
  const readOnly = useReadOnly();
  const utils = api.useUtils();
  const queryClient = useQueryClient();

  const accessView = (query: {
    error: unknown;
    isSuccess?: boolean;
    isFetching?: boolean;
    data: unknown;
  }) => ({
    error: query.error,
    isSuccess: query.isSuccess ?? (!query.error && query.data !== undefined),
    isFetching: query.isFetching,
  });

  const [denied, setDenied] = useState(false);
  const order = api.admin.patrolOrder.useQuery(undefined, {
    enabled: !denied,
  });
  const orderDenied = useSessionAccessDenied(accessView(order));

  if (orderDenied !== denied) setDenied(orderDenied);

  const evicted = useRef(false);
  useEffect(() => {
    if (denied && !evicted.current) {
      queryClient.removeQueries({
        queryKey: getQueryKey(api.admin.patrolOrder, undefined, "query"),
        exact: true,
      });
    }
    evicted.current = denied;
  }, [denied, queryClient]);

  const orderDirty = useRef(false);
  const [hasOrderChanges, setHasOrderChanges] = useState(false);
  const orderAdmission = useRef(false);
  const movedControl = useRef<HTMLButtonElement | null>(null);
  const [rooms, setRooms] = useState<{ id: string; name: string }[]>([]);
  const [expectedRoomIds, setExpectedRoomIds] = useState<string[]>([]);
  const latestOrderRef = useRef(order.data);
  useLayoutEffect(() => {
    latestOrderRef.current = order.data;
  }, [order.data]);

  const resetToLiveOrder = () => {
    const live = latestOrderRef.current ?? [];
    orderDirty.current = false;
    setHasOrderChanges(false);
    setRooms(live.map((r) => ({ id: r.id, name: r.name })));
    setExpectedRoomIds(live.map((r) => r.id));
  };

  const setOrder = api.admin.setPatrolOrder.useMutation({
    onSuccess: async (_data, variables) => {
      orderDirty.current = false;
      setHasOrderChanges(false);
      setExpectedRoomIds(variables.roomIds);
      await utils.admin.patrolOrder.invalidate();
    },
    onError: (error) => {
      if (queuedApprovalId(error)) {
        resetToLiveOrder();
      }
    },
    onSettled: () => {
      orderAdmission.current = false;
    },
  });
  const setOrderApprovalId = queuedApprovalId(setOrder.error);

  useEffect(() => {
    if (order.data && !orderDirty.current) {
      setRooms(order.data.map((r) => ({ id: r.id, name: r.name })));
      setExpectedRoomIds(order.data.map((r) => r.id));
    }
  }, [order.data]);

  const liveCatalogChanged =
    hasOrderChanges &&
    order.data !== undefined &&
    (order.data.length !== expectedRoomIds.length ||
      order.data.some((r, idx) => r.id !== expectedRoomIds[idx]));

  const move = (i: number, dir: -1 | 1, control: HTMLButtonElement | null) => {
    const j = i + dir;
    if (j < 0 || j >= rooms.length) return;
    movedControl.current = control;
    orderDirty.current = true;
    setHasOrderChanges(true);
    setRooms((rs) => {
      if (j < 0 || j >= rs.length) return rs;
      const next = [...rs];
      [next[i], next[j]] = [next[j]!, next[i]!];
      return next;
    });
  };

  useLayoutEffect(() => {
    // Keep the exact arrow when usable; at an endpoint use its enabled sibling.
    const control = movedControl.current;
    if (!control) return;
    const target = control.disabled
      ? control.parentElement?.querySelector<HTMLButtonElement>(
          "button:not(:disabled)",
        )
      : control;
    target?.focus({ preventScroll: true });
    movedControl.current = null;
  }, [rooms]);

  const title = t("admin.crew.orderHeading");
  const retry = () => {
    void order.refetch();
  };

  return (
    <section className="card space-y-3 p-5">
      <div>
        <h2 className="section-title">{title}</h2>
        <p className="muted mt-1 text-xs">{t("admin.crew.orderHelp")}</p>
      </div>

      {setOrderApprovalId ? (
        <QueuedApprovalNotice approvalId={setOrderApprovalId} />
      ) : (
        setOrder.error && (
          <StatusToast
            tone="error"
            announcement="alert"
            onDismiss={() => setOrder.reset?.()}
          >
            <AcademicError message={setOrder.error.message} />
          </StatusToast>
        )
      )}

      {orderDenied ? (
        <StatePanel
          kind="denied"
          title={t("managementRecovery.denied", { section: title })}
          action={
            <Button disabled={order.isFetching} onClick={retry}>
              {t("managementRecovery.retry", { section: title })}
            </Button>
          }
        />
      ) : (
        <QueryFeedback
          hasData={order.data !== undefined}
          loading={order.data === undefined}
          error={!!order.error}
          retrying={order.isFetching}
          loadingTitle={t("managementRecovery.loading", { section: title })}
          errorTitle={t(
            order.data === undefined
              ? "managementRecovery.loadFailed"
              : "managementRecovery.refreshFailed",
            { section: title },
          )}
          retryLabel={t("managementRecovery.retry", { section: title })}
          onRetry={retry}
        />
      )}

      {!orderDenied && order.data !== undefined && (
        <>
          <ol className="divide-y divide-slate-100">
            {rooms.map((room, i) => (
              <li key={room.id} className="flex items-center gap-3 py-2">
                <span className="w-6 shrink-0 text-sm font-semibold text-slate-600">
                  {i + 1}
                </span>
                <span className="min-w-0 flex-1 font-medium [overflow-wrap:anywhere] text-slate-800">
                  {room.name}
                </span>
                {!readOnly && (
                  <div className="flex shrink-0 gap-1">
                    <button
                      type="button"
                      className="btn-secondary btn-sm"
                      disabled={i === 0 || setOrder.isPending || !!order.error}
                      onClick={(event) => move(i, -1, event.currentTarget)}
                      aria-label={t("roomOrder.moveUpName", {
                        name: room.name,
                      })}
                    >
                      ↑
                    </button>
                    <button
                      type="button"
                      className="btn-secondary btn-sm"
                      disabled={
                        i === rooms.length - 1 ||
                        setOrder.isPending ||
                        !!order.error
                      }
                      onClick={(event) => move(i, 1, event.currentTarget)}
                      aria-label={t("roomOrder.moveDownName", {
                        name: room.name,
                      })}
                    >
                      ↓
                    </button>
                  </div>
                )}
              </li>
            ))}
            {rooms.length === 0 && !order.error && (
              <li className="muted py-2">{t("admin.crew.noRooms")}</li>
            )}
          </ol>
          {liveCatalogChanged && (
            <InlineNotice tone="warning">
              {t("roomOrder.catalogChanged")}
            </InlineNotice>
          )}
          {!readOnly && rooms.length > 0 && (
            <div className="flex flex-wrap items-center gap-3">
              <button
                type="button"
                className="btn-primary btn-sm"
                disabled={
                  setOrder.isPending || !!order.error || !hasOrderChanges
                }
                onClick={() => {
                  if (
                    orderAdmission.current ||
                    !orderDirty.current ||
                    order.error
                  )
                    return;
                  orderAdmission.current = true;
                  setOrder.mutate({
                    roomIds: rooms.map((r) => r.id),
                    expectedRoomIds,
                  });
                }}
              >
                {setOrder.isPending
                  ? t("admin.crew.saving")
                  : t("admin.crew.saveOrder")}
              </button>
              {hasOrderChanges && (
                <button
                  type="button"
                  className="btn-secondary btn-sm"
                  disabled={setOrder.isPending}
                  onClick={() => {
                    if (setOrder.isPending) return;
                    setOrder.reset?.();
                    resetToLiveOrder();
                  }}
                >
                  {t("roomOrder.reload")}
                </button>
              )}
              {setOrder.isSuccess && (
                <StatusToast
                  tone="success"
                  announcement="status"
                  onDismiss={() => setOrder.reset?.()}
                >
                  {t("admin.crew.saved")}
                </StatusToast>
              )}
            </div>
          )}
        </>
      )}
    </section>
  );
}

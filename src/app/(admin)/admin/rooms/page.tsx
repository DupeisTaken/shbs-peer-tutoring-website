"use client";

import { useMemo, useRef, useState, type ReactNode } from "react";
import { useTranslations } from "next-intl";
import { api } from "~/trpc/react";
import { REFERENCE_STALE_TIME } from "~/lib/query";
import { useReadOnly } from "~/app/_components/read-only";
import { useSafeLocale } from "~/app/_components/use-safe-locale";
import { useActionReview } from "~/app/_components/ui/action-review";
import {
  FieldError,
  useFormValidation,
} from "~/app/_components/ui/form-validation";
import { localizeClientError } from "~/lib/account-error-message";
import { formatClientError } from "~/lib/client-error-message";
import { invalidateAndReport } from "~/lib/invalidate-refresh";
import { RoomOrderEditor } from "~/app/_components/room-order-editor";
import { PatrolOrderSection } from "~/app/_components/patrol-order-section";
import { StatePanel } from "~/app/_components/ui/patterns";
import {
  useSessionAccessDenied,
  useSessionPageScroll,
} from "~/app/_components/session-view-state";
import { settleRefreshes } from "~/lib/settle-refreshes";
import {
  buildSharedBlockCounts,
  summarizeSharedRoomRules,
} from "~/lib/room-schedule-summary";
import { RoomCard } from "./room-card";
import { RoomNotice } from "./room-notice";
import { SharedBlockedPeriodsCard } from "./shared-blocked-periods-card";
import { CONTROL_CLASS, type Feedback, type Room } from "./types";

export default function RoomsPage() {
  const rootT = useTranslations();
  const t = useTranslations("admin.rooms");
  const recovery = useTranslations("managementRecovery");
  const locale = useSafeLocale();
  const viewer = useReadOnly();
  const utils = api.useUtils();
  // Deleting a room or shared rule can remove its card; review & recovery belong to the list.
  const review = useActionReview();
  const rooms = api.admin.rooms.useQuery(undefined, {
    staleTime: REFERENCE_STALE_TIME,
  });
  const timeSlots = api.admin.timeSlots.useQuery(undefined, {
    staleTime: REFERENCE_STALE_TIME,
  });
  const me = api.account.me.useQuery(undefined, {
    staleTime: REFERENCE_STALE_TIME,
  });
  const features = api.program.features.useQuery(undefined, {
    staleTime: REFERENCE_STALE_TIME,
  });
  const denied = useSessionAccessDenied(rooms, timeSlots, me);
  useSessionPageScroll({
    id: "rooms-v1",
    ready: !!rooms.data && !!me.data,
    enabled: !denied,
  });
  const coordinator = me.data?.role === "COORDINATOR";
  const readOnly =
    viewer ||
    !me.data ||
    !["ADMIN", "HEAD", "COORDINATOR"].includes(me.data.role);
  // The management booking grid and crew patrol order consume room changes;
  // invalidate both so Pairings and Patrol Order stay in sync after live writes.
  const invalidate = () =>
    settleRefreshes([
      () => invalidateAndReport(utils.admin.rooms),
      ...(utils.admin.patrolOrder
        ? [() => invalidateAndReport(utils.admin.patrolOrder)]
        : []),
    ]);
  const validationText = useTranslations("formValidation");
  const { containerRef, attempted, markAttempted, resetValidation } =
    useFormValidation<HTMLFormElement>();
  const [name, setName] = useState("");
  const [feedback, setFeedback] = useState<Feedback>(null);
  const createAdmittedRef = useRef(false);
  const create = api.admin.createRoom.useMutation({
    onSuccess: async () => {
      try {
        setName("");
        resetValidation();
        setFeedback({ message: t("saved") });
        await invalidate();
      } finally {
        createAdmittedRef.current = false;
      }
    },
    onError: (error) => {
      createAdmittedRef.current = false;
      setFeedback(
        error.data?.approvalId
          ? { message: t("queued"), requestId: error.data.approvalId }
          : {
              message: localizeClientError(
                error,
                locale,
                formatClientError(error, (key) => rootT(key)),
              ),
              error: true,
            },
      );
    },
    onSettled: () => {
      createAdmittedRef.current = false;
    },
  });

  const roomList = useMemo(() => rooms.data ?? [], [rooms.data]);
  const sharedCounts = useMemo(
    () => buildSharedBlockCounts(roomList),
    [roomList],
  );
  const sharedRules = useMemo(
    () => summarizeSharedRoomRules(roomList),
    [roomList],
  );

  if (denied)
    return (
      <StatePanel
        kind="denied"
        title={recovery("denied", { section: t("title") })}
      />
    );

  const reloadRooms = async (): Promise<Room[]> => {
    const result = await rooms.refetch();
    if (!result?.isSuccess || !result.data) {
      throw new Error(
        result?.error?.message ??
          recovery("loadFailed", { section: t("title") }),
      );
    }
    return result.data;
  };

  const renderRoom = (room: Room, orderControls?: ReactNode) => (
    <RoomCard
      key={room.id}
      room={room}
      roomsVersion={rooms.dataUpdatedAt ?? 0}
      slots={timeSlots.data ?? []}
      sharedCounts={sharedCounts}
      readOnly={readOnly}
      coordinator={coordinator}
      review={review}
      orderControls={orderControls}
      onChanged={invalidate}
      onReloadRooms={reloadRooms}
      onDeleted={() =>
        settleRefreshes([
          () => invalidateAndReport(utils.admin.rooms),
          ...(utils.admin.patrolOrder
            ? [() => invalidateAndReport(utils.admin.patrolOrder)]
            : []),
        ])
      }
    />
  );

  return (
    <div className="space-y-6">
      {!readOnly && review.dialog}
      <div>
        <h1 className="page-title">{t("title")}</h1>
        <p className="muted mt-1 max-w-3xl">{t("description")}</p>
      </div>
      <p className="rounded-lg border border-slate-200 bg-slate-50 px-4 py-3 text-sm text-slate-600">
        {readOnly
          ? t("viewerHelp")
          : coordinator
            ? t("coordinatorHelp")
            : t("adminHelp")}
      </p>
      {!readOnly && (
        <form
          ref={containerRef}
          noValidate
          className="flex flex-wrap items-start gap-2"
          onSubmit={(event) => {
            event.preventDefault();
            if (createAdmittedRef.current || create.isPending) return;
            if (!name.trim()) {
              markAttempted();
              return;
            }
            createAdmittedRef.current = true;
            setFeedback(null);
            create.mutate({ name: name.trim() });
          }}
        >
          <div className="min-w-0">
            <label className="block min-w-0 text-sm font-medium">
              {t("namePlaceholder")}
              <input
                required
                aria-invalid={attempted && !name.trim() ? true : undefined}
                aria-describedby={
                  attempted && !name.trim()
                    ? "room-create-name-error"
                    : undefined
                }
                value={name}
                onChange={(event) => setName(event.target.value)}
                className={`input mt-1 ${CONTROL_CLASS}`}
              />
            </label>
            <FieldError id="room-create-name-error">
              {attempted && !name.trim() ? validationText("enterName") : null}
            </FieldError>
          </div>
          <button
            type="submit"
            className={`btn-primary mt-6 ${CONTROL_CLASS}`}
            disabled={create.isPending}
          >
            {coordinator ? t("requestAddRoom") : t("addRoom")}
          </button>
        </form>
      )}
      <RoomNotice feedback={feedback} onDismiss={() => setFeedback(null)} />
      {(rooms.isLoading || me.isLoading) && (
        <p role="status" className="muted">
          {t("loading")}
        </p>
      )}
      {(rooms.error ?? timeSlots.error ?? me.error) && (
        <div role="alert" className="space-y-2 text-sm text-red-700">
          <p>
            {(() => {
              const queryError = rooms.error ?? timeSlots.error ?? me.error;
              return localizeClientError(
                queryError,
                locale,
                formatClientError(queryError, (key) => rootT(key)),
              );
            })()}
          </p>
          <button
            type="button"
            className={`btn-secondary ${CONTROL_CLASS}`}
            onClick={() => {
              void rooms.refetch();
              void timeSlots.refetch();
              void me.refetch();
            }}
          >
            {t("retry")}
          </button>
        </div>
      )}
      {roomList.length >= 2 && (
        <SharedBlockedPeriodsCard
          rooms={roomList}
          sharedRules={sharedRules}
          readOnly={readOnly}
          coordinator={coordinator}
          review={review}
          onChanged={invalidate}
          onRefresh={() => invalidateAndReport(utils.admin.rooms)}
        />
      )}
      <div className="space-y-4">
        {rooms.data &&
        !readOnly &&
        ["HEAD", "ADMIN", "COORDINATOR"].includes(me.data?.role ?? "") ? (
          <RoomOrderEditor
            rooms={rooms.data}
            canEdit={!rooms.error && !me.error}
            canApply={["HEAD", "ADMIN"].includes(me.data?.role ?? "")}
            onRefresh={async () => {
              const result = await rooms.refetch();
              if (!result.isSuccess)
                throw new Error(result.error?.message ?? t("loading"));
              await settleRefreshes([
                () => invalidateAndReport(utils.tutor.rooms),
                () => invalidateAndReport(utils.tutor.schedule),
              ]);
              return result.data;
            }}
          >
            {renderRoom}
          </RoomOrderEditor>
        ) : (
          rooms.data?.map((room) => renderRoom(room))
        )}
      </div>
      {rooms.data?.length === 0 && (
        <p className="card p-6 text-sm text-slate-500">{t("empty")}</p>
      )}
      {features.data?.CREW && <PatrolOrderSection />}
    </div>
  );
}

"use client";

import { useEffect, useState } from "react";
import { useTimeZone, useTranslations } from "next-intl";
import { api, type RouterOutputs } from "~/trpc/react";
import { DEFAULT_TIME_ZONE } from "~/i18n/config";
import { programDateKey } from "~/lib/program-time";
import { RoomGrid } from "~/app/_components/room-grid";
import {
  DatedRoomSchedule,
  parseRoomScheduleHash,
  type DatedRoomView,
} from "~/app/_components/dated-room-schedule";
import { Button } from "~/app/_components/ui/button";
import { useSessionAccessDenied } from "~/app/_components/session-view-state";
import { InlineNotice, StatePanel } from "~/app/_components/ui/patterns";

function RecurringRoomTemplate({
  initialData,
}: {
  initialData?: RouterOutputs["tutor"]["schedule"];
}) {
  const t = useTranslations("roomAllocation");
  const query = api.tutor.schedule.useQuery(
    undefined,
    initialData !== undefined ? { initialData } : undefined,
  );
  const denied = useSessionAccessDenied(query);
  const recovery = useTranslations("managementRecovery");
  const table = useTranslations("tablePatterns");
  if (denied || !query.data)
    return (
      <StatePanel
        kind={denied ? "denied" : query.error ? "error" : "loading"}
        title={
          denied
            ? recovery("denied", { section: table("schedule") })
            : query.error
              ? t("readFailed")
              : t("loading")
        }
        action={
          query.error ? (
            <Button onClick={() => void query.refetch()}>
              {t("retryRefresh")}
            </Button>
          ) : undefined
        }
      />
    );
  return (
    <div className="space-y-3">
      {query.error && (
        <InlineNotice
          tone="error"
          announcement="alert"
          action={
            <Button onClick={() => void query.refetch()}>
              {t("retryRefresh")}
            </Button>
          }
        >
          {t("readFailed")}
        </InlineNotice>
      )}
      <RoomGrid
        {...query.data}
        highlightTutorId={query.data.myTutorId}
        catalogReady={!query.isLoading}
        viewEnabled={!denied}
      />
    </div>
  );
}

/**
 * Tutor Rooms tab: one outer `.card` hosting the live Day/Week resource calendar
 * (preserving date & room selection when toggling to the recurring Weekly Template).
 */
export function TutorRoomSchedule({
  initialData,
  defaultMode,
}: {
  initialData?: RouterOutputs["tutor"]["schedule"];
  defaultMode?: "dated" | "template";
}) {
  const t = useTranslations("datedRoomSchedule");
  const timeZone = useTimeZone() ?? DEFAULT_TIME_ZONE;
  const initialToday = programDateKey(new Date(), timeZone);

  const [mode, setMode] = useState<"dated" | "template">(() => {
    if (
      typeof window !== "undefined" &&
      window.location.hash.startsWith("#room-schedule/")
    ) {
      return "dated";
    }
    return defaultMode ?? (initialData !== undefined ? "template" : "dated");
  });
  const [datedView, setDatedView] = useState<DatedRoomView>(() => {
    if (typeof window !== "undefined") {
      const parsed = parseRoomScheduleHash(window.location.hash);
      if (parsed.roomId) return "week";
    }
    return "day";
  });
  const [selectedDate, setSelectedDate] = useState<string>(() => {
    if (typeof window !== "undefined") {
      const parsed = parseRoomScheduleHash(window.location.hash);
      if (parsed.date) return parsed.date;
    }
    return initialToday;
  });
  const [selectedRoomId, setSelectedRoomId] = useState<string | null>(() => {
    if (typeof window !== "undefined") {
      const parsed = parseRoomScheduleHash(window.location.hash);
      if (parsed.roomId) return parsed.roomId;
    }
    return null;
  });

  useEffect(() => {
    const syncHash = () => {
      if (!window.location.hash.startsWith("#room-schedule/")) return;
      const parsed = parseRoomScheduleHash(window.location.hash);
      if (parsed.date) setSelectedDate(parsed.date);
      if (parsed.roomId) {
        setSelectedRoomId(parsed.roomId);
        setDatedView("week");
      }
      setMode("dated");
    };
    syncHash();
    window.addEventListener("hashchange", syncHash);
    window.addEventListener("popstate", syncHash);
    return () => {
      window.removeEventListener("hashchange", syncHash);
      window.removeEventListener("popstate", syncHash);
    };
  }, []);

  if (mode === "template") {
    return (
      <section className="card space-y-4 p-4 sm:p-5">
        <div className="flex flex-wrap items-center justify-between gap-3">
          <div>
            <h2 className="section-title">{t("templateViewMode")}</h2>
            <p className="muted mt-0.5 text-sm">{t("templateHelp")}</p>
          </div>
          <Button size="compact" onClick={() => setMode("dated")}>
            {t("backToLiveSchedule")}
          </Button>
        </div>
        <RecurringRoomTemplate initialData={initialData} />
      </section>
    );
  }

  return (
    <section className="card overflow-hidden">
      <DatedRoomSchedule
        view={datedView}
        onViewChange={setDatedView}
        selectedDate={selectedDate}
        onSelectedDateChange={setSelectedDate}
        selectedRoomId={selectedRoomId}
        onSelectedRoomIdChange={setSelectedRoomId}
        onOpenTemplate={() => setMode("template")}
      />
    </section>
  );
}

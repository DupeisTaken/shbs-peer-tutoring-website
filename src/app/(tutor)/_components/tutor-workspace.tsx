"use client";

import { useEffect, useState, type ReactNode } from "react";
import { useTranslations } from "next-intl";
import { SectionTabs } from "~/app/_components/ui/section-tabs";
import { focusVisibleContext } from "~/app/_components/focus-visible-context";
import { WorkspacePanelVisibilityProvider } from "~/app/_components/use-schedule-poll-sync";

const basePanels = [
  "schedule",
  "pairings",
  "rooms",
  "preferences",
  "history",
] as const;
const allPanels = [
  "schedule",
  "pairings",
  "chair",
  "rooms",
  "preferences",
  "history",
] as const;
type Panel = (typeof allPanels)[number];
export function tutorWorkspacePanel(
  hash: string,
  hasChair = false,
): Panel {
  if (hash === "#tutor-pairings") return "pairings";
  if (hash === "#room-schedule" || hash.startsWith("#room-schedule/"))
    return "rooms";
  if (hash === "#tutor-preferences" || hash === "#qualification-requests")
    return "preferences";
  if (hash === "#tutor-history") return "history";
  if (
    hasChair &&
    (hash === "#chair-interviews" || hash === "#tutor-interviews")
  )
    return "chair";
  return "schedule";
}
const targets: Record<Panel, string> = {
  schedule: "sessions",
  pairings: "tutor-pairings",
  chair: "chair-interviews",
  rooms: "room-schedule",
  preferences: "tutor-preferences",
  history: "tutor-history",
};

/** Both legacy routes render this owner. Panels mount on first access and stay
 * mounted while hidden, so switching context never discards a feature's draft. */
export function TutorWorkspace({
  header,
  notices,
  schedule,
  pairings,
  rooms,
  preferences,
  history,
  chair,
  attention,
}: Omit<Record<Panel, ReactNode>, "chair" | "rooms"> & {
  /** Optional Tier-2 workspace masthead title/summary block anchored above the flush tab bar. */
  header?: ReactNode;
  /** Optional workspace-wide alerts/consent notices kept visible across tabs inside the tabpanel. */
  notices?: ReactNode;
  rooms?: ReactNode;
  chair?: ReactNode;
  attention?: ReactNode;
}) {
  const t = useTranslations("tutor.workspace");
  const hasChair = chair !== undefined;
  const hasRooms = rooms !== undefined;
  const visiblePanels: readonly Panel[] = (
    hasChair ? allPanels : basePanels
  ).filter((panel) => panel !== "rooms" || hasRooms);
  const [selected, setSelected] = useState<Panel>("schedule");
  const activePanel: Panel = visiblePanels.includes(selected)
    ? selected
    : "schedule";
  const [visited, setVisited] = useState<Panel[]>(["schedule"]);
  if (!visited.includes(activePanel)) setVisited([...visited, activePanel]);
  useEffect(() => {
    let frame: number | undefined;
    const arrive = () => {
      const hash = window.location.hash;
      const nextPanel = (() => {
        const panel = tutorWorkspacePanel(hash, hasChair);
        return panel === "rooms" && !hasRooms ? "schedule" : panel;
      })();
      setSelected(nextPanel);
      if (frame !== undefined) cancelAnimationFrame(frame);
      // Plain dashboard visits without a fragment should keep top announcements
      // and urgent notices visible rather than jumping straight to #sessions.
      if (!hash) return;
      // A native dialog owns focus until deliberately dismissed, so keep URL
      // hash and active tab synchronized without stealing focus away from it.
      if (document.querySelector("dialog[open]")) return;
      frame = requestAnimationFrame(() => {
        if (
          window.location.hash === hash &&
          !document.querySelector("dialog[open]")
        )
          focusVisibleContext(
            document.getElementById(hash.slice(1)) ??
              document.getElementById(targets[nextPanel]),
          );
      });
    };
    arrive();
    window.addEventListener("hashchange", arrive);
    window.addEventListener("popstate", arrive);
    return () => {
      if (frame !== undefined) cancelAnimationFrame(frame);
      window.removeEventListener("hashchange", arrive);
      window.removeEventListener("popstate", arrive);
    };
  }, [hasChair, hasRooms]);
  const panelContent: Record<Panel, ReactNode> = {
    schedule: attention ? (
      <div className="space-y-4">
        {attention}
        {schedule}
      </div>
    ) : (
      schedule
    ),
    pairings,
    chair,
    rooms,
    preferences,
    history,
  };
  return (
    <div
      className={header ? "min-w-0" : "space-y-4"}
      onClickCapture={(event) => {
        if (
          event.button !== 0 ||
          event.metaKey ||
          event.ctrlKey ||
          event.shiftKey ||
          event.altKey ||
          event.defaultPrevented
        )
          return;
        const anchor = (event.target as HTMLElement).closest("a[href]");
        if (
          !(anchor instanceof HTMLAnchorElement) ||
          anchor.target ||
          anchor.hasAttribute("download") ||
          anchor.closest("dialog[open]")
        )
          return;
        const url = new URL(anchor.href);
        if (
          url.origin !== window.location.origin ||
          !["/dashboard", "/schedule"].includes(url.pathname) ||
          !url.hash ||
          url.search
        )
          return;
        event.preventDefault();
        // Localize legacy cross-route links without unmounting the live workspace.
        const hash =
          url.hash === "#tutor-interviews"
            ? hasChair
              ? "#chair-interviews"
              : "#tutor-appointments"
            : url.hash;
        if (window.location.hash === hash) {
          window.history.replaceState(window.history.state, "", hash);
        } else {
          window.history.pushState(window.history.state, "", hash);
        }
        window.dispatchEvent(new HashChangeEvent("hashchange"));
      }}
    >
      <SectionTabs
        label={t("label")}
        items={visiblePanels.map((value) => ({ value, label: t(value) }))}
        value={activePanel}
        flush={Boolean(header)}
        renderLayout={
          header
            ? ({ tablist, tabpanel }) => (
                <>
                  {/* Non-sticky Tier-2 masthead (never <header> so print styles retain page H1/hours). */}
                  <div className="border-b border-slate-200 bg-slate-50">
                    <div className="mx-auto max-w-6xl px-4 pt-5 sm:pt-6 lg:px-6">
                      {header}
                      {tablist}
                    </div>
                  </div>
                  <div className="mx-auto max-w-6xl px-4 py-5 sm:py-6 lg:px-6">
                    {tabpanel}
                  </div>
                </>
              )
            : undefined
        }
        onChange={(value) => {
          setSelected(value);
          // Keep native Back/Forward and existing notification fragments meaningful.
          window.history.pushState(null, "", `#${targets[value]}`);
        }}
      >
        <div className="space-y-5">
          {notices ? <div className="space-y-4 empty:hidden">{notices}</div> : null}
          {visiblePanels.map((panel) => (
            <div key={panel} hidden={panel !== activePanel}>
              {visited.includes(panel) || activePanel === panel ? (
                <WorkspacePanelVisibilityProvider visible={panel === activePanel}>
                  {panelContent[panel]}
                </WorkspacePanelVisibilityProvider>
              ) : null}
            </div>
          ))}
        </div>
      </SectionTabs>
    </div>
  );
}

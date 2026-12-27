"use client";
import { SectionLinks } from "~/app/_components/section-links";
import { useRouter, useSearchParams } from "next/navigation";
import { useEffect, useRef } from "react";
import { useTranslations } from "next-intl";
import { tuteeViews, resolveTuteeView } from "./views";
import {
  useSessionViewState,
  useSessionViewVerified,
} from "~/app/_components/session-view-state";
import { viewEnum } from "~/lib/session-view-state";

export function TuteeNavigation({ flush = false }: { flush?: boolean }) {
  const t = useTranslations("tuteePortal");
  const params = useSearchParams();
  const router = useRouter();
  const verified = useSessionViewVerified();
  const explicit = params.has("view");
  const selected = resolveTuteeView(params.get("view"));
  const [remembered, remember] = useSessionViewState({
    id: "student-view-v1",
    initialState: "dashboard",
    parse: viewEnum(tuteeViews),
  });
  const initialRecallCheckedRef = useRef(false);
  const sawExplicitRef = useRef(false);
  useEffect(() => {
    // Validated URL choices (including unknown links falling back to Dashboard)
    // remain authoritative. Only an initial bare workspace entry recalls the
    // previous view; returning to bare `/student` via browser Back after an
    // explicit `?view=` stays on Dashboard so Back navigation is never trapped.
    if (explicit) {
      sawExplicitRef.current = true;
    }
    if (!verified) return;
    if (explicit) {
      initialRecallCheckedRef.current = true;
      if (remembered !== selected) remember(selected);
      return;
    }
    if (!initialRecallCheckedRef.current && !sawExplicitRef.current) {
      initialRecallCheckedRef.current = true;
      if (remembered !== "dashboard" && !window.location.hash) {
        router.replace(`/student?view=${remembered}`, { scroll: false });
      }
      return;
    }
    initialRecallCheckedRef.current = true;
    if (sawExplicitRef.current) {
      sawExplicitRef.current = false;
      if (remembered !== "dashboard") remember("dashboard");
    }
  }, [explicit, selected, remembered, remember, router, verified]);
  return (
    <SectionLinks
      label={t("navigation")}
      currentHref={`/student?view=${selected}`}
      flush={flush}
      items={tuteeViews.map((view) => ({
        href: `/student?view=${view}`,
        label: t(view),
      }))}
    />
  );
}

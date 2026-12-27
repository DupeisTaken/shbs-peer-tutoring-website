"use client";

import {
  useCallback,
  useContext,
  useEffect,
  useLayoutEffect,
  useMemo,
  useRef,
  useState,
} from "react";
import { useTranslations } from "next-intl";
import { QueryClientContext } from "@tanstack/react-query";
import { getQueryKey } from "@trpc/react-query";

import { SectionTabs } from "~/app/_components/ui/section-tabs";
import { InlineNotice, StatePanel } from "~/app/_components/ui/patterns";
import { Button } from "~/app/_components/ui/button";
import { api } from "~/trpc/react";
import { useReadOnly } from "~/app/_components/read-only";
import { useSafeLocale } from "~/app/_components/use-safe-locale";
import { useActionReview } from "~/app/_components/ui/action-review";
import { invalidateAndReport } from "~/lib/invalidate-refresh";
import { localizeAccountErrorOrFallback } from "~/lib/account-error-message";
import { formatClientError } from "~/lib/client-error-message";
import { trpcQueryKey } from "~/lib/trpc-query-key";
import { TranslationIntentRecovery } from "~/app/_components/translation-intent-recovery";
import { useTranslationIntent } from "~/app/_components/use-translation-intent";
import {
  useSessionAccessDenied,
  useSessionPageScroll,
  useSessionViewState,
} from "~/app/_components/session-view-state";
import { viewEnum } from "~/lib/session-view-state";
import type { LandingEditorView } from "~/lib/landing-editor-view";
import {
  LandingIntentContext,
  LandingReviewContext,
  LandingViewContext,
  refreshFresh,
  type LandingIntent,
  type LandingScene,
  type Tab,
} from "./landing-context";
import { ContentEditor } from "./content-editor";
import { NewsManager } from "./news-manager";
import { ImageLibrary } from "./image-library";
import { SectionsManager } from "./sections-manager";
import { LayoutEditor } from "./layout-editor";
import { PagesManager } from "./pages-manager";

export { LayoutEditor } from "./layout-editor";

/**
 * Editor for the public landing page (/). Tabs cover layout, fixed text slots (hero, CTAs, feature
 * cards), expandable sections, standalone pages, program news, and the uploaded-image library. All
 * writes go through the `home` router (translatorProcedure); image upload posts to
 * /api/admin/home-images. Edits are live — no redeploy — because the landing renderer reads the
 * same DB rows.
 */
export default function LandingAdminPage({
  initialView,
}: { initialView?: LandingEditorView } = {}) {
  const t = useTranslations();
  const locale = useSafeLocale();
  const readOnly = useReadOnly();
  const utils = api.useUtils();
  const me = api.account.me.useQuery();
  const accountDenied = useSessionAccessDenied({
    ...me,
    isSuccess: me.isSuccess && me.data != null,
    denialKey: "landing-account",
    queryKey: getQueryKey(api.account.me, undefined, "query"),
  });
  const missingAccount = me.isSuccess && me.data == null;
  const [verifiedActor, setVerifiedActor] = useState<string>();
  if (me.isSuccess && !me.error && me.data?.id && verifiedActor !== me.data.id)
    setVerifiedActor(me.data.id);
  const actorId =
    !accountDenied && me.data?.id === verifiedActor ? verifiedActor : undefined;
  const committedActor = useRef(verifiedActor);
  useLayoutEffect(() => {
    committedActor.current = verifiedActor;
  });
  const management =
    !!me.data && ["HEAD", "ADMIN", "COORDINATOR"].includes(me.data.role);
  const privateAccess = !!actorId && management && !!me.data?.canTranslate;
  const mode =
    me.data?.role === "HEAD" || me.data?.role === "ADMIN" ? "PUBLISH" : "DRAFT";
  const review = useActionReview();
  const [scenes, setScenes] = useState<Partial<Record<Tab, LandingScene>>>({});
  const reportScene = useCallback((key: Tab, scene: LandingScene) => {
    setScenes((old) =>
      JSON.stringify(old[key]) === JSON.stringify(scene)
        ? old
        : { ...old, [key]: scene },
    );
  }, []);
  const images = api.home.images.useQuery(undefined, {
    enabled: privateAccess,
  });
  const imageDenied = useSessionAccessDenied({
    ...images,
    isSuccess: images.isSuccess && Array.isArray(images.data),
    denialKey: "landing-images",
    queryKey: trpcQueryKey(api.home.images, ["home", "images"]),
  });
  const concealed = !privateAccess || imageDenied;
  const canSubmit = !readOnly && !concealed && !me.error && me.isSuccess;
  const live = useRef({ actorId, canSubmit });
  useLayoutEffect(() => {
    live.current = { actorId, canSubmit };
  });
  const active = useRef(false);
  useLayoutEffect(() => {
    active.current = true;
    return () => {
      active.current = false;
    };
  }, []);
  const intent = useTranslationIntent({
    actorId,
    mode,
    canSubmit,
    refreshAuthority: async () => {
      const fresh = await me.refetch();
      if (fresh.error || !fresh.data)
        throw new Error("Landing account authority could not be refreshed.");
      return {
        actorId: fresh.data.id,
        mode:
          fresh.data.role === "HEAD" || fresh.data.role === "ADMIN"
            ? "PUBLISH"
            : "DRAFT",
        canSubmit:
          !readOnly &&
          !!fresh.data.canTranslate &&
          ["HEAD", "ADMIN", "COORDINATOR"].includes(fresh.data.role),
      };
    },
  });
  const { submit: submitIntent, blocked: intentBlocked } = intent;
  const lease = useRef<{
    token: symbol;
    actorId: string;
    accepted: boolean;
  } | null>(null);
  const [leaseBusy, setLeaseBusy] = useState(false);
  const [submitFailed, setSubmitFailed] = useState(false);
  useLayoutEffect(() => {
    if (actorId && lease.current && lease.current.actorId !== actorId) {
      lease.current = null;
      setLeaseBusy(false);
    }
  }, [actorId]);
  const blocked = intentBlocked || leaseBusy;
  const maySynchronize = useCallback(
    () =>
      active.current &&
      !!actorId &&
      live.current.actorId === actorId &&
      live.current.canSubmit,
    [actorId],
  );
  const submit = useCallback<LandingIntent["submit"]>(
    async (operation, business, raw, handlers) => {
      const originalActor = live.current.actorId;
      if (
        !originalActor ||
        !live.current.canSubmit ||
        lease.current ||
        intentBlocked
      )
        return { status: "BLOCKED" };
      const token = Symbol(operation);
      lease.current = { token, actorId: originalActor, accepted: false };
      setLeaseBusy(true);
      setSubmitFailed(false);
      const owns = () =>
        lease.current?.token === token &&
        committedActor.current === originalActor;
      const release = () => {
        if (owns()) {
          lease.current = null;
          setLeaseBusy(false);
        }
      };
      try {
        const result = await submitIntent(operation, business, raw, {
          onAccepted: async (receipt, context) => {
            if (!owns()) return;
            // Terminal evidence settles the original local lease before any read.
            lease.current!.accepted = true;
            const synchronize = context.synchronize && maySynchronize();
            await handlers.onAccepted(receipt, { synchronize });
            if (synchronize && maySynchronize()) release();
          },
          onStopped: async (receipt) => {
            if (!owns()) return;
            try {
              await handlers.onStopped?.(receipt);
            } finally {
              release();
            }
          },
        });
        if (result.status === "BLOCKED") release();
        // UNKNOWN retains the exact original lease until accepted/stop evidence.
        return result;
      } catch {
        release();
        if (committedActor.current === originalActor) setSubmitFailed(true);
        return { status: "BLOCKED" };
      }
    },
    [intentBlocked, submitIntent, maySynchronize],
  );
  const queryClient = useContext(QueryClientContext);
  const intentContextValue = useMemo<LandingIntent>(
    () => ({ submit, blocked, maySynchronize, queryClient }),
    [submit, blocked, maySynchronize, queryClient],
  );
  const imageList = useMemo(() => images.data ?? [], [images.data]);
  const reviewNow = useRef(review);
  useLayoutEffect(() => {
    reviewNow.current = review;
  });
  const revoked = useRef(false);
  useEffect(() => {
    if (concealed && !revoked.current) {
      revoked.current = true;
      reviewNow.current.revoke();
    }
    if (!concealed) revoked.current = false;
  }, [concealed]);
  const [tab, setTab, reconcileTab] = useSessionViewState<Tab>({
    id: "landing.tab.v1",
    initialState: initialView ?? "layout",
    parse: viewEnum([
      "layout",
      "content",
      "sections",
      "pages",
      "news",
      "images",
    ]),
    enabled: !concealed,
  });
  const [openedTabs, setOpenedTabs] = useState<ReadonlySet<Tab>>(
    () => new Set([initialView ?? "layout"]),
  );
  const [appliedView, setAppliedView] = useState<LandingEditorView>();
  if (!concealed && appliedView !== initialView) {
    setAppliedView(initialView);
    // An allowlisted preview return wins once over remembered navigation. Later tab
    // clicks remain local choices, and bare /admin/landing keeps session restoration.
    if (initialView) {
      reconcileTab(initialView);
      setOpenedTabs((previous) => new Set(previous).add(initialView));
    }
  }
  const scene =
    tab === "images"
      ? { ready: !!images.data, denied: imageDenied, scope: "" }
      : scenes[tab];
  useSessionPageScroll({
    id: "landing",
    scope: JSON.stringify([tab, scene?.scope ?? ""]),
    ready: !!images.data && !!scene?.ready,
    enabled: !concealed && !scene?.denied,
  });

  // Order groups the landing-page surfaces (layout → content → sections → news) ahead of standalone
  // pages and the shared image library. Each tab carries a one-line description shown below the bar.
  const tabs: { key: Tab; label: string; desc: string }[] = [
    {
      key: "layout",
      label: t("admin.landing.tabs.layout"),
      desc: t("admin.landing.tabDesc.layout"),
    },
    {
      key: "content",
      label: t("admin.landing.tabs.content"),
      desc: t("admin.landing.tabDesc.content"),
    },
    {
      key: "sections",
      label: t("admin.landing.tabs.sections"),
      desc: t("admin.landing.tabDesc.sections"),
    },
    {
      key: "news",
      label: t("admin.landing.tabs.news"),
      desc: t("admin.landing.tabDesc.news"),
    },
    {
      key: "pages",
      label: t("admin.landing.tabs.pages"),
      desc: t("admin.landing.tabDesc.pages"),
    },
    {
      key: "images",
      label: t("admin.landing.tabs.images"),
      desc: t("admin.landing.tabDesc.images"),
    },
  ];
  const activeDesc = tabs.find((tb) => tb.key === tab)?.desc;

  return (
    <LandingIntentContext.Provider value={intentContextValue}>
      <LandingViewContext.Provider value={reportScene}>
        <LandingReviewContext.Provider value={review}>
          <div className="space-y-6">
            <TranslationIntentRecovery
              actorId={actorId}
              refreshAuthority={async () => {
                await me.refetch();
              }}
            />
            {concealed ? (
              <StatePanel
                kind={
                  accountDenied || imageDenied || !!me.data
                    ? "denied"
                    : me.error || missingAccount
                      ? "error"
                      : "loading"
                }
                title={t(
                  me.data || accountDenied || imageDenied
                    ? "uiPatterns.editorDenied"
                    : me.error || missingAccount
                      ? "uiPatterns.loadFailed"
                      : "admin.landing.loading",
                )}
                action={
                  <Button onClick={() => void me.refetch()}>
                    {t("uiPatterns.retry")}
                  </Button>
                }
              />
            ) : (
              <div key={actorId} className="space-y-6">
                {!readOnly && review.dialog}
                {submitFailed && (
                  <InlineNotice tone="error" announcement="alert">
                    {t("translationIntent.submitFailed")}
                  </InlineNotice>
                )}
                <div className="flex flex-wrap items-start justify-between gap-3">
                  <div>
                    <h1 className="page-title">{t("admin.landing.title")}</h1>
                    <p className="muted mt-1">{t("admin.landing.subtitle")}</p>
                  </div>
                  {/* Opens the real landing page (drafts + hidden sections shown) in a new tab. */}
                  <a
                    href="/landing-preview"
                    target="_blank"
                    rel="noopener noreferrer"
                    className="btn-secondary btn-sm shrink-0"
                  >
                    {t("admin.landing.preview.button")}{" "}
                    <span aria-hidden="true">↗</span>
                    <span className="sr-only">
                      {" "}
                      ({t("common.opensInNewTab")})
                    </span>
                  </a>
                </div>

                <SectionTabs
                  label={t("admin.landing.title")}
                  items={tabs.map((item) => ({
                    value: item.key,
                    label: item.label,
                  }))}
                  value={tab}
                  onChange={(next) => {
                    setOpenedTabs((previous) => new Set(previous).add(next));
                    setTab(next);
                  }}
                >
                  {activeDesc && (
                    <p className="muted mb-4 text-sm">{activeDesc}</p>
                  )}
                  {images.error && (
                    <div className="mb-4">
                      <StatePanel
                        kind="error"
                        title={t("uiPatterns.loadFailed")}
                        action={
                          <Button onClick={() => void images.refetch()}>
                            {t("uiPatterns.retry")}
                          </Button>
                        }
                      >
                        {localizeAccountErrorOrFallback(
                          images.error.message,
                          locale,
                          formatClientError(images.error, (key) => t(key)),
                        )}
                      </StatePanel>
                    </div>
                  )}
                  {/* Opened tab owners keep their drafts and pending callbacks. Initial
              queries remain lazy until a tab has actually been visited. */}
                  {(openedTabs.has("layout") || tab === "layout") && (
                    <div hidden={tab !== "layout"}>
                      <LayoutEditor images={imageList} readOnly={readOnly} />
                    </div>
                  )}
                  {(openedTabs.has("content") || tab === "content") && (
                    <div hidden={tab !== "content"}>
                      <ContentEditor images={imageList} readOnly={readOnly} />
                    </div>
                  )}
                  {(openedTabs.has("sections") || tab === "sections") && (
                    <div hidden={tab !== "sections"}>
                      <SectionsManager
                        images={imageList}
                        readOnly={readOnly}
                      />
                    </div>
                  )}
                  {(openedTabs.has("pages") || tab === "pages") && (
                    <div hidden={tab !== "pages"}>
                      <PagesManager images={imageList} readOnly={readOnly} />
                    </div>
                  )}
                  {(openedTabs.has("news") || tab === "news") && (
                    <div hidden={tab !== "news"}>
                      <NewsManager images={imageList} readOnly={readOnly} />
                    </div>
                  )}
                  {(openedTabs.has("images") || tab === "images") && (
                    <div hidden={tab !== "images"}>
                      <ImageLibrary
                        images={imageList}
                        loading={images.isLoading}
                        loadError={Boolean(images.error)}
                        readOnly={readOnly}
                        onChanged={async () => {
                          await refreshFresh({
                            refetch:
                              typeof images.refetch === "function"
                                ? () => images.refetch({ throwOnError: true })
                                : undefined,
                            invalidate: () =>
                              invalidateAndReport(utils.home.images),
                          });
                        }}
                      />
                    </div>
                  )}
                </SectionTabs>
              </div>
            )}
          </div>
        </LandingReviewContext.Provider>
      </LandingViewContext.Provider>
    </LandingIntentContext.Provider>
  );
}

/** Denied-route recovery mounts identity and own metadata only, never editor reads. */
export function LandingIntentRecovery() {
  const t = useTranslations();
  const me = api.account.me.useQuery();
  const denied = useSessionAccessDenied({
    ...me,
    isSuccess: me.isSuccess && me.data != null,
    denialKey: "landing-recovery-account",
    queryKey: getQueryKey(api.account.me, undefined, "query"),
  });
  const missing = me.isSuccess && me.data == null;
  const [verified, setVerified] = useState<string>();
  if (me.isSuccess && !me.error && me.data?.id && verified !== me.data.id)
    setVerified(me.data.id);
  const actorId = !denied && me.data?.id === verified ? verified : undefined;
  return (
    <>
      {!actorId && (
        <StatePanel
          kind={denied ? "denied" : me.error || missing ? "error" : "loading"}
          title={t("uiPatterns.loadFailed")}
          action={
            <Button onClick={() => void me.refetch()}>
              {t("uiPatterns.retry")}
            </Button>
          }
        />
      )}
      <TranslationIntentRecovery
        actorId={actorId}
        refreshAuthority={async () => {
          await me.refetch();
        }}
      />
    </>
  );
}

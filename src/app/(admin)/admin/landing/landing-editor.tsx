"use client";

import {
  createContext,
  memo,
  useCallback,
  useContext,
  useEffect,
  useId,
  useLayoutEffect,
  useMemo,
  useRef,
  useState,
} from "react";
import { useTimeZone, useTranslations } from "next-intl";
import {
  QueryClientContext,
  type QueryClient,
  type QueryKey,
} from "@tanstack/react-query";
import { getQueryKey } from "@trpc/react-query";
import { programDateKey } from "~/lib/program-time";

import { SectionTabs } from "~/app/_components/ui/section-tabs";
import {
  FormActions,
  InlineNotice,
  StatePanel,
} from "~/app/_components/ui/patterns";
import { Button } from "~/app/_components/ui/button";
import { FieldRequirement } from "~/app/_components/field-requirement";
import { FieldError, useFormValidation } from "~/app/_components/ui/form-validation";
import { api } from "~/trpc/react";
import { Markdown } from "~/app/_components/markdown";
import { DisclosureIcon } from "~/app/_components/icons";
import { useReadOnly } from "~/app/_components/read-only";
import { useUnsavedChangesGuard } from "~/app/_components/use-unsaved-changes-guard";
import { useActionReview } from "~/app/_components/ui/action-review";
import {
  invalidateAndReport,
  refreshAndRead,
  resolveTrpcQueryKey,
  type FetchRefreshTarget,
} from "~/lib/invalidate-refresh";
import { settleRefreshes } from "~/lib/settle-refreshes";
import { queuedApprovalId } from "~/lib/approval-outcome";
import { formatHomeImageUploadError } from "~/lib/home-image-upload-error";
import { localizeAccountErrorOrFallback } from "~/lib/account-error-message";
import { formatClientError } from "~/lib/client-error-message";
import { trpcQueryKey } from "~/lib/trpc-query-key";
import { useSafeLocale } from "~/app/_components/use-safe-locale";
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
  type Block,
  type LeafBlock,
  CONTENT_BLOCK_TYPES,
  SYSTEM_BLOCK_TYPES,
  isSystemBlock,
} from "~/lib/page-blocks";
import { ABOUT_PAGE_SLUG } from "~/lib/about-content";

/**
 * Editor for the public landing page (/). Three tabs: the fixed text slots (hero, CTAs, feature
 * cards), the program-news feed, and the uploaded-image library. All writes go through the `home`
 * router (translatorProcedure); image upload posts to /api/admin/home-images. Edits are live —
 * no redeploy — because the landing renderer reads the same DB rows.
 */

type Tab = "layout" | "content" | "sections" | "pages" | "news" | "images";
type LandingScene = { ready: boolean; denied: boolean; scope: string };
const LandingViewContext = createContext<
  ((tab: Tab, scene: LandingScene) => void) | null
>(null);
/** Each lazy panel reports its own usable query, so unrelated image loading cannot
 * trigger viewport restoration before the selected editor is mounted. */
function useLandingScene(tab: Tab, scene: LandingScene, active = true) {
  const report = useContext(LandingViewContext);
  const { ready, denied, scope } = scene;
  useEffect(() => {
    if (active) report?.(tab, { ready, denied, scope });
  }, [report, tab, ready, denied, scope, active]);
}

// The route owns destructive reviews, independently of a card or selected tab.
// Removing a record or switching tabs cannot discard an accepted write's recovery.
const LandingReviewContext = createContext<ReturnType<
  typeof useActionReview
> | null>(null);
function useLandingReview() {
  const review = useContext(LandingReviewContext);
  if (!review) throw new Error("Landing review requires its route owner.");
  return review;
}

type LandingIntent = {
  submit: ReturnType<typeof useTranslationIntent>["submit"];
  blocked: boolean;
  maySynchronize: () => boolean;
  queryClient?: QueryClient;
};
const LandingIntentContext = createContext<LandingIntent | null>(null);
function useLandingIntent() {
  const owner = useContext(LandingIntentContext);
  if (!owner) throw new Error("Landing text writes require their route owner.");
  return owner;
}
async function synchronizeLandingText<TData, TInput = undefined>(
  owner: LandingIntent,
  target: FetchRefreshTarget<TInput, TData>,
  input: TInput,
  queryKey?: QueryKey,
) {
  if (!owner.maySynchronize())
    throw new Error("Landing read authority is unavailable.");
  const rows = await refreshAndRead(target, input, [], {
    queryClient: owner.queryClient,
    queryKey,
  });
  if (!owner.maySynchronize())
    throw new Error("Landing read authority is unavailable.");
  if (!Array.isArray(rows))
    throw new Error("Landing text could not be refreshed.");
}

type MutationErrorLike = {
  message: string;
  data?: { code?: string | null; approvalId?: string | null } | null;
} | null | undefined;

function isStaleConflictError(error: MutationErrorLike): boolean {
  return (
    !!error &&
    !error.data?.approvalId &&
    (error.data?.code === "CONFLICT" || error.data?.code === "NOT_FOUND")
  );
}

async function refreshFresh<T>(options: {
  fetch?: () => Promise<T>;
  refetch?: () => Promise<{ data?: T; error?: unknown }>;
  invalidate?: () => Promise<unknown>;
}): Promise<T | undefined> {
  if (options.fetch) {
    return await options.fetch();
  }
  if (options.refetch) {
    const result = await options.refetch();
    if (result?.error) {
      const msg =
        result.error instanceof Error
          ? result.error.message
          : typeof result.error === "object" &&
              "message" in result.error &&
              typeof result.error.message === "string"
            ? result.error.message
            : "Refresh failed.";
      throw result.error instanceof Error ? result.error : new Error(msg);
    }
    return result?.data;
  }
  if (options.invalidate) {
    await options.invalidate();
  }
  return undefined;
}

/** Shared mutation error, CONFLICT/NOT_FOUND reload, and post-save refresh recovery feedback. */
function MutationFeedback({
  error,
  onReload,
  reloadLabel,
  reloading = false,
  reloadError,
  refreshError,
  refreshing = false,
  onRetryRefresh,
  busy = false,
}: {
  error?: MutationErrorLike;
  onReload?: () => void;
  reloadLabel?: string;
  reloading?: boolean;
  reloadError?: string | null;
  refreshError?: string | null;
  refreshing?: boolean;
  onRetryRefresh?: () => void;
  busy?: boolean;
}) {
  const t = useTranslations();
  const locale = useSafeLocale();
  const approvalId = error?.data?.approvalId;
  const isConflict = !approvalId && error?.data?.code === "CONFLICT";
  const isNotFound = !approvalId && error?.data?.code === "NOT_FOUND";
  const errorMessage = error
    ? localizeAccountErrorOrFallback(
        error.message,
        locale,
        isNotFound
          ? t("errorRecovery.notFound")
          : isConflict
            ? t("errorRecovery.conflict")
            : t("errorRecovery.generic"),
      )
    : null;
  return (
    <>
      {approvalId && (
        <InlineNotice tone="warning" announcement="status">
          {t("approvals.queuedBody")}
        </InlineNotice>
      )}
      {(isConflict || isNotFound) && errorMessage && (
        <InlineNotice
          tone="error"
          announcement={reloadError ? "status" : "alert"}
          action={
            onReload ? (
              <Button
                variant="secondary"
                size="compact"
                disabled={reloading || busy}
                onClick={onReload}
              >
                {reloadLabel ?? t("profileCompletion.reload")}
              </Button>
            ) : undefined
          }
        >
          {errorMessage}
        </InlineNotice>
      )}
      {errorMessage && !approvalId && !isConflict && !isNotFound && (
        <p role="alert" className="text-sm text-red-600">
          {errorMessage}
        </p>
      )}
      {reloadError && (
        <p role="alert" className="text-sm text-red-600">
          {localizeAccountErrorOrFallback(
            reloadError,
            locale,
            t("uiPatterns.loadFailed"),
          )}
        </p>
      )}
      {refreshError && (
        <InlineNotice
          tone="warning"
          announcement="alert"
          action={
            onRetryRefresh ? (
              <Button
                variant="secondary"
                size="compact"
                disabled={refreshing}
                onClick={onRetryRefresh}
              >
                {t("profileCompletion.retryRefresh")}
              </Button>
            ) : undefined
          }
        >
          {t("profileCompletion.refreshFailed")}
        </InlineNotice>
      )}
    </>
  );
}

type ImageInfo = {
  id: string;
  url: string;
  alt: string | null;
  mimeType: string;
  byteSize: number;
  createdByName: string | null;
  createdAt: Date;
};

/** field.key → the leaf under admin.landing.fields.* */
const FIELD_LABEL: Record<string, string> = {
  tagline: "tagline",
  heroTitle: "heroTitle",
  intro: "intro",
  ctaPrimary: "ctaPrimary",
  ctaSecondary: "ctaSecondary",
  heroImageId: "heroImage",
  "features.students.title": "studentsTitle",
  "features.students.body": "studentsBody",
  "features.tutors.title": "tutorsTitle",
  "features.tutors.body": "tutorsBody",
  "features.team.title": "teamTitle",
  "features.team.body": "teamBody",
  footer: "footer",
};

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
                    {t("admin.landing.preview.button")} ↗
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

// ---------------------------------------------------------------------------
// Tab 1 — fixed text slots
// ---------------------------------------------------------------------------

/**
 * The fixed slots, grouped so the editor mirrors the page's anatomy (top → bottom) rather than a
 * flat field dump. Keys map to HOME_FIELDS in src/server/home/content.ts.
 */
const CONTENT_GROUPS: { key: string; fields: string[] }[] = [
  { key: "hero", fields: ["tagline", "heroTitle", "intro", "heroImageId"] },
  { key: "buttons", fields: ["ctaPrimary", "ctaSecondary"] },
  {
    key: "features",
    fields: [
      "features.students.title",
      "features.students.body",
      "features.tutors.title",
      "features.tutors.body",
      "features.team.title",
      "features.team.body",
    ],
  },
  { key: "footer", fields: ["footer"] },
];

function ContentEditor({
  images,
  readOnly,
}: {
  images: ImageInfo[];
  readOnly: boolean;
}) {
  const t = useTranslations();
  const languages = api.i18n.languages.useQuery();
  const denied = useSessionAccessDenied({
    ...languages,
    denialKey: "landing-content-languages",
    queryKey: trpcQueryKey(api.i18n.languages, ["i18n", "languages"]),
  });
  const [locale, setLocale] = useSessionViewState({
    id: "landing.content.locale.v1",
    initialState: "en",
    parse: viewEnum((languages.data ?? []).map((language) => language.code)),
    enabled: !denied,
    restoreReady: !!languages.data,
  });
  useLandingScene(
    "content",
    { ready: false, denied, scope: locale },
    denied || !languages.data,
  );
  const [openedLocales, setOpenedLocales] = useState<ReadonlySet<string>>(
    () => new Set(["en"]),
  );

  if (denied) return <p role="alert">{t("uiPatterns.loadFailed")}</p>;
  return (
    <div className="space-y-5">
      <p className="muted text-sm">{t("saveBoundary.form")}</p>
      <label className="flex items-center gap-2 text-sm">
        <span className="muted">{t("common.language")}</span>
        <select
          value={locale}
          onChange={(e) => {
            setOpenedLocales((previous) =>
              new Set(previous).add(e.target.value),
            );
            setLocale(e.target.value);
          }}
          className="select field-auto min-w-32"
        >
          {(languages.data ?? []).map((l) => (
            <option key={l.code} value={l.code}>
              {l.label}
              {l.code === "en" ? ` (${t("admin.landing.defaultLang")})` : ""}
            </option>
          ))}
        </select>
      </label>

      {[...new Set([...openedLocales, locale])].map((language) => (
        <div key={language} hidden={language !== locale}>
          <ContentLocaleEditor
            locale={language}
            images={images}
            readOnly={readOnly}
            active={!!languages.data && language === locale && !denied}
          />
        </div>
      ))}
    </div>
  );
}

/** Each visited language owns its field drafts and query; a background update
 * cannot seed a different language into an already edited field. */
function ContentLocaleEditor({
  locale,
  images,
  readOnly,
  active,
}: {
  locale: string;
  images: ImageInfo[];
  readOnly: boolean;
  active: boolean;
}) {
  const t = useTranslations();
  const content = api.home.content.useQuery({ locale });
  const denied = useSessionAccessDenied({
    ...content,
    denialKey: `landing-content:${locale}`,
    queryKey: trpcQueryKey(api.home.content, ["home", "content"], { locale }),
  });
  useLandingScene(
    "content",
    { ready: !!content.data, denied, scope: locale },
    active,
  );
  const utils = api.useUtils();
  const owner = useLandingIntent();
  const refresh = () =>
    synchronizeLandingText(
      owner,
      utils.home.content,
      { locale },
      resolveTrpcQueryKey(api.home.content, { locale }),
    );
  const byKey = new Map(
    (content.data ?? []).map((field) => [field.key, field]),
  );
  if (denied) return <p role="alert">{t("uiPatterns.loadFailed")}</p>;
  return (
    <div className="space-y-5">
      {content.isLoading && (
        <p className="muted text-sm">{t("admin.landing.loading")}</p>
      )}
      {!content.isLoading && content.error && (
        <StatePanel
          kind="error"
          title={t("uiPatterns.loadFailed")}
          action={
            <Button onClick={() => void content.refetch()}>
              {t("uiPatterns.retry")}
            </Button>
          }
        />
      )}

      {!content.isLoading &&
        content.data &&
        CONTENT_GROUPS.map((group) => (
          <section key={group.key} className="card p-5">
            <h2 className="section-title">
              {t(`admin.landing.groups.${group.key}.title`)}
            </h2>
            {/* Retain placement guidance only where field labels do not explain the group. */}
            {group.key !== "buttons" && group.key !== "footer" && (
              <p className="muted mt-0.5 mb-3 text-sm">
                {t(`admin.landing.groups.${group.key}.desc`)}
              </p>
            )}
            <div className="mt-3 divide-y divide-slate-100">
              {group.fields.map((key) => {
                const field = byKey.get(key);
                if (!field) return null;
                return field.kind === "image" ? (
                  <ImageSlotField
                    key={key + locale}
                    locale={locale}
                    field={field}
                    images={images}
                    readOnly={readOnly}
                    onSaved={refresh}
                  />
                ) : (
                  <ContentField
                    key={key + locale}
                    locale={locale}
                    field={field}
                    readOnly={readOnly}
                    onSaved={refresh}
                  />
                );
              })}
            </div>
          </section>
        ))}
    </div>
  );
}

type ContentFieldData = {
  key: string;
  kind: "line" | "multiline" | "image";
  global: boolean;
  hasAppTitle: boolean;
  default: string | null;
  override: string | null;
};

function ContentField({
  locale,
  field,
  readOnly,
  onSaved,
}: {
  locale: string;
  field: ContentFieldData;
  readOnly: boolean;
  onSaved: () => Promise<unknown>;
}) {
  const t = useTranslations();
  const baseline = field.override ?? field.default ?? "";
  const fieldId = useId();
  const [value, setValue] = useState(baseline);
  const owner = useLandingIntent();
  const save = api.home.setContent.useMutation({ retry: false });
  const submit = (next: string) =>
    owner.submit(
      "home.setContent",
      { locale, key: field.key, value: next },
      (input) => save.mutateAsync(input),
      {
        onAccepted: async (_receipt, { synchronize }) => {
          if (synchronize) await onSaved();
        },
      },
    );
  const dirty = value !== baseline;
  useUnsavedChangesGuard(dirty);
  const label = t(
    `admin.landing.fields.${FIELD_LABEL[field.key] ?? field.key}`,
  );

  return (
    <div className="py-4 first:pt-0">
      <div className="mb-1 flex items-center justify-between gap-2">
        <label className="label mb-0" htmlFor={fieldId}>
          {label}
        </label>
        <span
          className={field.override != null ? "badge-amber" : "badge-slate"}
        >
          {field.override != null
            ? t("admin.landing.badge.custom")
            : t("admin.landing.badge.default")}
        </span>
      </div>
      {field.kind === "multiline" ? (
        <textarea
          id={fieldId}
          className="textarea w-full"
          rows={3}
          value={value}
          readOnly={readOnly}
          disabled={owner.blocked}
          onChange={(e) => setValue(e.target.value)}
          placeholder={field.default ?? ""}
        />
      ) : (
        <input
          id={fieldId}
          className="input w-full"
          value={value}
          readOnly={readOnly}
          disabled={owner.blocked}
          onChange={(e) => setValue(e.target.value)}
          placeholder={field.default ?? ""}
        />
      )}
      <div className="mt-1.5 flex flex-col gap-2 sm:flex-row sm:flex-wrap sm:items-center sm:gap-3">
        {field.hasAppTitle && (
          // The hint literally shows the `{appTitle}` token, but ICU reads it as a required
          // variable — feed it the literal string so it renders verbatim instead of throwing.
          <span className="muted text-xs">
            {t("admin.landing.appTitleHint", { appTitle: "{appTitle}" })}
          </span>
        )}
        {!readOnly && (
          <div className="flex flex-wrap items-center gap-3 sm:ms-auto">
            {save.error?.data?.approvalId && (
              <InlineNotice tone="warning" announcement="status">
                {t("approvals.queuedBody")}
              </InlineNotice>
            )}
            {save.error && !save.error.data?.approvalId && (
              <span role="alert" className="text-xs text-red-600">
                {localizeAccountErrorOrFallback(
                  save.error.message,
                  locale,
                  formatClientError(save.error, (key) => t(key)),
                )}
              </span>
            )}
            {field.override != null && (
              <button
                type="button"
                className="link text-xs"
                disabled={owner.blocked}
                onClick={() => {
                  if (owner.blocked) return;
                  setValue(field.default ?? "");
                  void submit("");
                }}
              >
                {t("admin.landing.revert")}
              </button>
            )}
            <button
              type="button"
              className="btn-primary btn-sm"
              disabled={!dirty || owner.blocked}
              onClick={() => {
                if (!owner.blocked) void submit(value);
              }}
            >
              {t("common.save")}
            </button>
          </div>
        )}
      </div>
    </div>
  );
}

/** The hero-image slot: pick from the uploaded library (stored globally, locale-agnostic). */
function ImageSlotField({
  locale,
  field,
  images,
  readOnly,
  onSaved,
}: {
  locale: string;
  field: ContentFieldData;
  images: ImageInfo[];
  readOnly: boolean;
  onSaved: () => Promise<unknown>;
}) {
  const t = useTranslations();
  const fieldId = useId();
  const owner = useLandingIntent();
  const save = api.home.setContent.useMutation({ retry: false });
  const [selection, setSelection] = useState<string>();
  const current = selection ?? field.override;
  const label = t(
    `admin.landing.fields.${FIELD_LABEL[field.key] ?? field.key}`,
  );

  return (
    <div className="py-4 first:pt-0">
      <label className="label" htmlFor={fieldId}>
        {label}
      </label>
      <div className="mt-2 flex flex-wrap items-center gap-4">
        {current ? (
          // eslint-disable-next-line @next/next/no-img-element
          <img
            src={`/api/images/${current}`}
            alt=""
            className="h-20 w-32 rounded-md border border-slate-200 object-cover"
          />
        ) : (
          <div className="flex h-20 w-32 items-center justify-center rounded-md border border-dashed border-slate-300 text-xs text-slate-600">
            {t("admin.landing.content.heroImage.none")}
          </div>
        )}
        {!readOnly && (
          <div className="flex flex-col gap-2">
            <select
              id={fieldId}
              disabled={owner.blocked}
              className="select field-auto min-w-44"
              value={current ?? ""}
              onChange={(e) => {
                if (owner.blocked) return;
                const value = e.target.value;
                setSelection(value);
                void owner.submit(
                  "home.setContent",
                  { locale, key: field.key, value },
                  (input) => save.mutateAsync(input),
                  {
                    onAccepted: async (_receipt, { synchronize }) => {
                      if (!synchronize) return;
                      await onSaved();
                      if (owner.maySynchronize()) setSelection(undefined);
                    },
                  },
                );
              }}
            >
              <option value="">
                {t("admin.landing.content.heroImage.choose")}
              </option>
              {images.map((img) => (
                <option key={img.id} value={img.id}>
                  {img.alt ?? img.id.slice(0, 8)}
                </option>
              ))}
            </select>
            {images.length === 0 && (
              <span className="muted text-xs">
                {t("admin.landing.content.heroImage.uploadFirst")}
              </span>
            )}
          </div>
        )}
      </div>
    </div>
  );
}

// ---------------------------------------------------------------------------
// Tab 2 — program news
// ---------------------------------------------------------------------------

type TranslationRow = { locale: string; title: string; body: string };
type NewsPostRow = {
  id: string;
  status: "DRAFT" | "PUBLISHED" | "ARCHIVED";
  pinned: boolean;
  publishedAt: Date | null;
  createdByName: string | null;
  createdAt: Date;
  updatedAt: Date;
  translations: TranslationRow[];
};

const STATUS_BADGE: Record<string, string> = {
  DRAFT: "badge-slate",
  PUBLISHED: "badge-green",
  ARCHIVED: "badge-amber",
};

function NewsManager({
  images,
  readOnly,
}: {
  images: ImageInfo[];
  readOnly: boolean;
}) {
  const t = useTranslations();
  const uiLocale = useSafeLocale();
  const news = api.home.news.useQuery();
  const denied = useSessionAccessDenied({
    ...news,
    denialKey: "landing-news",
    queryKey: trpcQueryKey(api.home.news, ["home", "news"]),
  });
  useLandingScene("news", { ready: !!news.data, denied, scope: "" });
  const utils = api.useUtils();
  const refresh = () =>
    refreshFresh({
      fetch:
        typeof utils.home.news.fetch === "function"
          ? () => utils.home.news.fetch(undefined, { staleTime: 0 })
          : undefined,
      refetch:
        typeof news.refetch === "function"
          ? () => news.refetch({ throwOnError: true })
          : undefined,
      invalidate: () => invalidateAndReport(utils.home.news),
    });

  const [title, setTitle] = useState("");
  const [body, setBody] = useState("");
  const [createRefreshFailed, setCreateRefreshFailed] = useState(false);
  const [createRefreshing, setCreateRefreshing] = useState(false);
  const newTitleId = useId();
  const newBodyId = useId();
  const validationText = useTranslations("formValidation");
  const {
    formRef: createSectionRef,
    attempted: createAttempted,
    markAttempted: markCreateAttempted,
    resetValidation: resetCreateValidation,
  } = useFormValidation<HTMLElement>();
  const recoverNewsRefresh = async () => {
    setCreateRefreshing(true);
    try {
      await refresh();
      setCreateRefreshFailed(false);
    } catch {
      setCreateRefreshFailed(true);
    } finally {
      setCreateRefreshing(false);
    }
  };
  const create = api.home.createNews.useMutation({
    onSuccess: () => {
      setTitle("");
      setBody("");
      resetCreateValidation();
      void recoverNewsRefresh();
    },
  });

  if (denied) return <p role="alert">{t("uiPatterns.loadFailed")}</p>;
  return (
    <div className="space-y-5">
      {!readOnly && (
        <section ref={createSectionRef} className="card space-y-3 p-5">
          <h2 className="section-title">{t("admin.landing.news.new.title")}</h2>
          <div className="space-y-1">
            <label htmlFor={newTitleId} className="label">
              {t("admin.landing.news.new.titleLabel")}
            </label>
            <input
              id={newTitleId}
              className="input w-full"
              value={title}
              aria-invalid={
                createAttempted && !title.trim() ? true : undefined
              }
              aria-describedby={
                createAttempted && !title.trim()
                  ? "landing-news-title-error"
                  : undefined
              }
              onChange={(e) => setTitle(e.target.value)}
              placeholder={t("admin.landing.news.new.titlePlaceholder")}
            />
            <FieldError id="landing-news-title-error">
              {createAttempted && !title.trim()
                ? validationText("titleRequired")
                : null}
            </FieldError>
          </div>
          <div className="space-y-1">
            <label htmlFor={newBodyId} className="label">
              {t("admin.landing.news.new.bodyLabel")}
            </label>
            <textarea
              id={newBodyId}
              className="textarea w-full font-mono text-base lg:text-xs"
              rows={5}
              value={body}
              onChange={(e) => setBody(e.target.value)}
              placeholder={t("admin.landing.news.new.bodyPlaceholder")}
            />
          </div>
          <div className="flex items-center gap-3">
            <button
              type="button"
              className="btn-primary btn-sm"
              disabled={create.isPending}
              onClick={() => {
                if (!title.trim()) {
                  markCreateAttempted();
                  return;
                }
                resetCreateValidation();
                create.mutate({ title: title.trim(), body });
              }}
            >
              {t("admin.landing.news.new.create")}
            </button>
            {create.error?.data?.approvalId && (
              <InlineNotice tone="warning" announcement="status">
                {t("approvals.queuedBody")}
              </InlineNotice>
            )}
            {create.error && !create.error.data?.approvalId && (
              <span role="alert" className="text-sm text-red-600">
                {localizeAccountErrorOrFallback(
                  create.error.message,
                  uiLocale,
                  formatClientError(create.error, (key) => t(key)),
                )}
              </span>
            )}
          </div>
          {createRefreshFailed && (
            <InlineNotice
              tone="warning"
              announcement="status"
              action={
                <Button
                  size="compact"
                  disabled={createRefreshing}
                  onClick={() => void recoverNewsRefresh()}
                >
                  {t("profileCompletion.retryRefresh")}
                </Button>
              }
            >
              {t("profileCompletion.refreshFailed")}
            </InlineNotice>
          )}
        </section>
      )}

      {news.isLoading && (
        <p className="muted text-sm">{t("admin.landing.loading")}</p>
      )}
      {!news.isLoading && news.error && (
        <StatePanel
          kind="error"
          title={t("uiPatterns.loadFailed")}
          action={
            <Button onClick={() => void news.refetch()}>
              {t("uiPatterns.retry")}
            </Button>
          }
        />
      )}
      {!news.isLoading && !news.error && (news.data ?? []).length === 0 && (
        <p className="muted text-sm">{t("admin.landing.news.empty")}</p>
      )}
      {(news.data ?? []).map((post) => (
        <NewsPostCard
          key={post.id}
          post={post}
          images={images}
          readOnly={readOnly}
          onChanged={refresh}
        />
      ))}
    </div>
  );
}

function NewsPostCard({
  post,
  images,
  readOnly,
  onChanged,
}: {
  post: NewsPostRow;
  images: ImageInfo[];
  readOnly: boolean;
  onChanged: () => Promise<unknown>;
}) {
  const t = useTranslations();
  const timeZone = useTimeZone();
  const review = useLandingReview();
  const utils = api.useUtils();
  const activeRef = useRef(true);
  useEffect(() => {
    activeRef.current = true;
    return () => {
      activeRef.current = false;
    };
  }, []);
  const submitLock = useRef(false);
  const syncLock = useRef(false);
  const reloadLock = useRef(false);
  const [syncing, setSyncing] = useState(false);
  const [refreshError, setRefreshError] = useState<string | null>(null);
  const [reloading, setReloading] = useState(false);
  const [reloadError, setReloadError] = useState<string | null>(null);
  const syncNews = async () => {
    if (!activeRef.current || syncLock.current || reloadLock.current) return;
    syncLock.current = true;
    setSyncing(true);
    setRefreshError(null);
    try {
      await onChanged();
    } catch (error) {
      if (!activeRef.current) return;
      setRefreshError(
        error instanceof Error ? error.message : t("uiPatterns.loadFailed"),
      );
    } finally {
      syncLock.current = false;
      if (activeRef.current) setSyncing(false);
    }
  };
  const update = api.home.updateNews.useMutation({
    onSuccess: async () => {
      await syncNews();
    },
    onSettled: () => {
      submitLock.current = false;
    },
  });
  const del = api.home.deleteNews.useMutation();
  const owner = useLandingIntent();
  const saveTr = api.home.setNewsTranslation.useMutation({ retry: false });
  const removeTr = api.home.removeNewsTranslation.useMutation();
  const updateBusy =
    update.isPending ||
    syncing ||
    !!refreshError ||
    reloading ||
    isStaleConflictError(update.error);
  const runUpdate = (patch: {
    status?: "DRAFT" | "PUBLISHED" | "ARCHIVED";
    pinned?: boolean;
    publishedAt?: string | null;
  }) => {
    if (
      readOnly ||
      updateBusy ||
      submitLock.current ||
      syncLock.current ||
      reloadLock.current
    )
      return;
    submitLock.current = true;
    setReloadError(null);
    update.mutate({
      id: post.id,
      ...patch,
      expectedUpdatedAt: post.updatedAt,
    });
  };
  const reloadNews = async () => {
    if (
      reloading ||
      update.isPending ||
      submitLock.current ||
      syncLock.current ||
      reloadLock.current
    )
      return;
    reloadLock.current = true;
    setReloading(true);
    setReloadError(null);
    try {
      await onChanged();
      if (!activeRef.current) return;
      update.reset?.();
      setRefreshError(null);
    } catch (error) {
      if (!activeRef.current) return;
      setReloadError(
        error instanceof Error ? error.message : t("uiPatterns.loadFailed"),
      );
    } finally {
      reloadLock.current = false;
      if (activeRef.current) setReloading(false);
    }
  };

  const en = post.translations.find((tr) => tr.locale === "en");
  const heading =
    en?.title ??
    post.translations[0]?.title ??
    t("admin.landing.news.untitled");
  const dateValue = post.publishedAt
    ? programDateKey(new Date(post.publishedAt), timeZone)
    : "";

  return (
    <section className="card space-y-4 p-5">
      <div className="flex flex-wrap items-start justify-between gap-3">
        <div>
          <div className="flex flex-wrap items-center gap-2">
            <h3 className="text-base font-semibold text-slate-900">
              {heading}
            </h3>
            <span className={STATUS_BADGE[post.status]}>
              {t(`admin.landing.news.status.${post.status}`)}
            </span>
            {post.pinned && (
              <span className="badge-slate">
                {t("admin.landing.news.pinnedBadge")}
              </span>
            )}
          </div>
          {post.createdByName && (
            <p className="muted mt-1 text-xs">
              {t("admin.landing.news.byline", { who: post.createdByName })}
            </p>
          )}
        </div>
        {!readOnly && (
          <div className="flex flex-wrap items-center gap-2">
            {post.status !== "PUBLISHED" && (
              <button
                type="button"
                className="btn-primary btn-sm"
                disabled={updateBusy}
                onClick={() => runUpdate({ status: "PUBLISHED" })}
              >
                {t("admin.landing.news.actions.publish")}
              </button>
            )}
            {post.status === "PUBLISHED" && (
              <button
                type="button"
                className="btn-secondary btn-sm"
                disabled={updateBusy}
                onClick={() => runUpdate({ status: "DRAFT" })}
              >
                {t("admin.landing.news.actions.unpublish")}
              </button>
            )}
            <button
              type="button"
              className="btn-secondary btn-sm"
              disabled={updateBusy}
              onClick={() => runUpdate({ pinned: !post.pinned })}
            >
              {post.pinned
                ? t("admin.landing.news.actions.unpin")
                : t("admin.landing.news.actions.pin")}
            </button>
            {post.status !== "ARCHIVED" ? (
              <button
                type="button"
                className="btn-secondary btn-sm"
                disabled={updateBusy}
                onClick={() => runUpdate({ status: "ARCHIVED" })}
              >
                {t("admin.landing.news.actions.archive")}
              </button>
            ) : (
              <button
                type="button"
                className="btn-secondary btn-sm"
                disabled={updateBusy}
                onClick={() => runUpdate({ status: "DRAFT" })}
              >
                {t("admin.landing.news.actions.restore")}
              </button>
            )}
            <button
              type="button"
              className="link-danger text-xs"
              disabled={review.blocked("news:" + post.id)}
              onClick={() =>
                review.open({
                  key: "news:" + post.id,
                  title: t("admin.landing.news.actions.confirmDelete"),
                  description: t("actionReview.contentHelp"),
                  details: <p>{heading}</p>,
                  confirmLabel: t("common.delete"),
                  commit: () => del.mutateAsync({ id: post.id }),
                  refresh: () => invalidateAndReport(utils.home.news),
                  approvalId: queuedApprovalId,
                })
              }
            >
              {t("common.delete")}
            </button>
          </div>
        )}
      </div>

      {!readOnly && (
        <MutationFeedback
          error={update.error}
          onReload={() => void reloadNews()}
          reloading={reloading}
          reloadError={reloadError}
          refreshError={refreshError}
          refreshing={syncing}
          onRetryRefresh={() => void syncNews()}
          busy={update.isPending}
        />
      )}
      {!readOnly && (
        <label className="flex items-center gap-2 text-sm">
          <span className="muted">{t("admin.landing.news.dateLabel")}</span>
          <input
            type="date"
            className="input field-auto"
            value={dateValue}
            disabled={updateBusy}
            onChange={(e) =>
              runUpdate({ publishedAt: e.target.value || null })
            }
          />
        </label>
      )}

      <LocalizedTranslations
        recordKey={`news:${post.id}`}
        recordTitle={heading}
        translations={post.translations}
        images={images}
        readOnly={readOnly}
        onSave={(locale, title, body) => {
          if (owner.blocked) return;
          void owner.submit(
            "home.setNewsTranslation",
            { postId: post.id, locale, title, body },
            (input) => saveTr.mutateAsync(input),
            {
              onAccepted: async (_receipt, { synchronize }) => {
                if (synchronize)
                  await synchronizeLandingText(
                    owner,
                    utils.home.news,
                    undefined,
                    resolveTrpcQueryKey(api.home.news, undefined),
                  );
              },
            },
          );
        }}
        saving={owner.blocked}
        saveError={saveTr.error?.message}
        onRemove={(locale) => removeTr.mutateAsync({ postId: post.id, locale })}
        onRemoved={() => invalidateAndReport(utils.home.news)}
        removing={removeTr.isPending}
      />
    </section>
  );
}

/**
 * Per-locale title + markdown body editor shared by news posts and landing sections. The language
 * picker offers `en` (the fallback) plus any added languages; the parent owns the save/remove
 * mutations so the same UI drives different routers.
 */
function LocalizedTranslations({
  recordKey,
  recordTitle,
  translations,
  images,
  readOnly,
  onSave,
  saving,
  saveError,
  onRemove,
  removing,
  onRemoved,
}: {
  recordKey: string;
  recordTitle: string;
  translations: TranslationRow[];
  images: ImageInfo[];
  readOnly: boolean;
  onSave: (locale: string, title: string, body: string) => void;
  saving: boolean;
  saveError: string | undefined;
  onRemove: (locale: string) => Promise<unknown>;
  onRemoved: () => Promise<unknown>;
  removing: boolean;
}) {
  const t = useTranslations();
  const languageSelectId = useId();
  const review = useLandingReview();
  const languages = api.i18n.languages.useQuery();
  const langs = useMemo(
    () => (languages.data ?? []).map((l) => ({ code: l.code, label: l.label })),
    [languages.data],
  );
  const byLocale = useMemo(
    () => new Map(translations.map((tr) => [tr.locale, tr])),
    [translations],
  );
  const codes = langs.map((l) => l.code);
  const labelFor = (c: string) => langs.find((l) => l.code === c)?.label ?? c;

  const existing = [
    "en",
    ...codes.filter((c) => c !== "en" && byLocale.has(c)),
    ...[...byLocale.keys()].filter((c) => c !== "en" && !codes.includes(c)),
  ];
  const [drafts, setDrafts] = useState<string[]>([]);
  const available = [
    ...existing,
    ...drafts.filter((d) => !existing.includes(d)),
  ];
  const notAdded = codes.filter((c) => !available.includes(c));
  const [active, setActive] = useState("en");
  const [openedLocales, setOpenedLocales] = useState<ReadonlySet<string>>(
    () => new Set(["en"]),
  );
  const changeLocale = (locale: string) => {
    setOpenedLocales((previous) => new Set(previous).add(locale));
    setActive(locale);
  };
  const isDraft = !byLocale.has(active);

  return (
    <div className="border-t border-slate-100 pt-3">
      <div className="mb-3 flex flex-wrap items-center gap-2">
        <label htmlFor={languageSelectId} className="muted text-sm">
          {t("admin.landing.translation.language")}
        </label>
        <select
          id={languageSelectId}
          value={active}
          onChange={(e) => changeLocale(e.target.value)}
          className="select field-auto min-w-32"
        >
          {available.map((c) => (
            <option key={c} value={c}>
              {labelFor(c)}
              {c === "en" ? ` (${t("admin.landing.defaultLang")})` : ""}
            </option>
          ))}
        </select>
        {!readOnly && notAdded.length > 0 && (
          <select
            value=""
            disabled={saving}
            aria-label={t("admin.landing.translation.add")}
            onChange={(e) => {
              const c = e.target.value;
              if (!c) return;
              setDrafts((d) => [...d, c]);
              changeLocale(c);
            }}
            className="select field-auto min-w-40"
          >
            <option value="">{t("admin.landing.translation.add")}</option>
            {notAdded.map((c) => (
              <option key={c} value={c}>
                {labelFor(c)}
              </option>
            ))}
          </select>
        )}
      </div>

      {available
        .filter((locale) => openedLocales.has(locale))
        .map((locale) => (
          <div key={locale} hidden={locale !== active}>
            <LocalizedBodyEditor
              locale={locale}
              row={byLocale.get(locale)}
              images={images}
              readOnly={readOnly}
              onSave={onSave}
              saving={saving}
              saveError={saveError}
            />
          </div>
        ))}

      {!readOnly && active !== "en" && (
        <div className="mt-2">
          {isDraft ? (
            <button
              type="button"
              className="link text-xs"
              disabled={saving}
              onClick={() => {
                setDrafts((d) => d.filter((x) => x !== active));
                setOpenedLocales(
                  (previous) =>
                    new Set(
                      [...previous].filter((locale) => locale !== active),
                    ),
                );
                setActive("en");
              }}
            >
              {t("admin.landing.translation.discard")}
            </button>
          ) : (
            <button
              type="button"
              className="link-danger text-xs"
              disabled={
                saving || removing || review.blocked(`${recordKey}:${active}`)
              }
              onClick={() =>
                review.open({
                  key: `${recordKey}:${active}`,
                  title: t("admin.landing.translation.confirmRemove", {
                    lang: labelFor(active),
                  }),
                  description: t("actionReview.translationHelp"),
                  details: (
                    <p>
                      {recordTitle} · {labelFor(active)}
                    </p>
                  ),
                  confirmLabel: t("common.delete"),
                  commit: () => onRemove(active),
                  refresh: async () => {
                    await onRemoved();
                    setActive("en");
                  },
                  approvalId: queuedApprovalId,
                  repeatAfterRefresh: true,
                })
              }
            >
              {t("admin.landing.translation.remove")}
            </button>
          )}
        </div>
      )}
    </div>
  );
}

function LocalizedBodyEditor({
  locale,
  row,
  images,
  readOnly,
  onSave,
  saving,
  saveError,
}: {
  locale: string;
  row: TranslationRow | undefined;
  images: ImageInfo[];
  readOnly: boolean;
  onSave: (locale: string, title: string, body: string) => void;
  saving: boolean;
  saveError: string | undefined;
}) {
  const t = useTranslations();
  const validationText = useTranslations("formValidation");
  const fieldId = useId();
  const { formRef, attempted, markAttempted, resetValidation } =
    useFormValidation<HTMLFormElement>();
  const [title, setTitle] = useState(row?.title ?? "");
  const [body, setBody] = useState(row?.body ?? "");
  const [preview, setPreview] = useState(false);
  const bodyRef = useRef<HTMLTextAreaElement>(null);
  const dirty = title !== (row?.title ?? "") || body !== (row?.body ?? "");
  useUnsavedChangesGuard(dirty);
  const titleInvalid = attempted && !title.trim();
  const titleErrorId = `${fieldId}-title-error`;

  const insertImage = (img: ImageInfo) => {
    const snippet = `![${img.alt ?? ""}](${img.url})`;
    const el = bodyRef.current;
    if (el && typeof el.selectionStart === "number") {
      const start = el.selectionStart;
      const end = el.selectionEnd;
      setBody(body.slice(0, start) + snippet + body.slice(end));
    } else {
      setBody(body ? `${body}\n\n${snippet}` : snippet);
    }
  };

  return (
    <form
      ref={formRef}
      noValidate
      className="space-y-2"
      onSubmit={(e) => {
        e.preventDefault();
        if (readOnly || !dirty || saving) return;
        if (!title.trim()) {
          markAttempted();
          return;
        }
        resetValidation();
        onSave(locale, title.trim(), body);
      }}
    >
      <div>
        <label className="label" htmlFor={`${fieldId}-title`}>
          {t("admin.landing.translation.titleLabel")}
        </label>
        <input
          id={`${fieldId}-title`}
          className="input w-full font-semibold"
          aria-invalid={titleInvalid || undefined}
          aria-describedby={titleInvalid ? titleErrorId : undefined}
          value={title}
          readOnly={readOnly}
          disabled={saving}
          onChange={(e) => setTitle(e.target.value)}
          placeholder={t("admin.landing.translation.titlePlaceholder")}
        />
        <FieldError id={titleErrorId}>
          {titleInvalid ? validationText("titleRequired") : null}
        </FieldError>
      </div>
      {preview ? (
        <div className="min-h-[6rem] rounded-md border border-slate-200 px-3 py-2 text-sm text-slate-700">
          {body.trim() ? (
            <Markdown>{body}</Markdown>
          ) : (
            <span className="muted">
              {t("admin.landing.translation.previewEmpty")}
            </span>
          )}
        </div>
      ) : (
        <div>
          <label className="label" htmlFor={`${fieldId}-body`}>
            {t("admin.landing.translation.bodyLabel")}
          </label>
          <textarea
            id={`${fieldId}-body`}
            ref={bodyRef}
            className="textarea w-full font-mono text-base lg:text-xs"
            rows={6}
            value={body}
            readOnly={readOnly}
            disabled={saving}
            onChange={(e) => setBody(e.target.value)}
            placeholder={t("admin.landing.translation.bodyPlaceholder")}
          />
        </div>
      )}
      <div className="flex flex-col gap-2 sm:flex-row sm:flex-wrap sm:items-center sm:justify-between sm:gap-3">
        <div className="flex flex-wrap items-center gap-3">
          <button
            type="button"
            className="link text-xs"
            onClick={() => setPreview((v) => !v)}
          >
            {preview
              ? t("admin.landing.translation.edit")
              : t("admin.landing.translation.preview")}
          </button>
          {!readOnly && images.length > 0 && !preview && (
            <select
              value=""
              aria-label={t("admin.landing.translation.insertImage")}
              disabled={saving}
              onChange={(e) => {
                const img = images.find((i) => i.id === e.target.value);
                if (img) insertImage(img);
              }}
              className="select field-auto min-w-40 text-base lg:text-xs"
            >
              <option value="">
                {t("admin.landing.translation.insertImage")}
              </option>
              {images.map((img) => (
                <option key={img.id} value={img.id}>
                  {img.alt ?? img.id.slice(0, 8)}
                </option>
              ))}
            </select>
          )}
        </div>
        {!readOnly && (
          <div className="flex flex-wrap items-center gap-3 sm:ms-auto">
            {saveError && (
              <span role="alert" className="text-xs text-red-600">
                {saveError}
              </span>
            )}
            <button
              type="submit"
              className="btn-primary btn-sm"
              disabled={!dirty || saving}
            >
              {t("common.save")}
            </button>
          </div>
        )}
      </div>
    </form>
  );
}

// ---------------------------------------------------------------------------
// Tab 3 — image library
// ---------------------------------------------------------------------------

function ImageLibrary({
  images,
  loading,
  loadError = false,
  readOnly,
  onChanged,
}: {
  images: ImageInfo[];
  loading: boolean;
  loadError?: boolean;
  readOnly: boolean;
  onChanged: () => Promise<unknown>;
}) {
  const t = useTranslations();
  const locale = useSafeLocale();
  const review = useLandingReview();
  const utils = api.useUtils();
  const fileRef = useRef<HTMLInputElement>(null);
  const [uploadRefreshFailed, setUploadRefreshFailed] = useState(false);
  const [uploadRefreshing, setUploadRefreshing] = useState(false);
  const fileId = useId();
  const hintId = useId();
  const altId = useId();
  const [alt, setAlt] = useState("");
  const [uploading, setUploading] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const [copied, setCopied] = useState<string | null>(null);
  const del = api.home.deleteImage.useMutation();
  const activeRef = useRef(true);
  useEffect(() => {
    activeRef.current = true;
    return () => {
      activeRef.current = false;
    };
  }, []);
  const editAltLock = useRef(false);
  const altRefreshLock = useRef(false);
  const [altRefreshing, setAltRefreshing] = useState(false);
  const [altRefreshError, setAltRefreshError] = useState<string | null>(null);
  const [altRefreshSeq, setAltRefreshSeq] = useState(0);
  const refreshAfterAlt = useCallback(async () => {
    if (!activeRef.current || altRefreshLock.current) return;
    altRefreshLock.current = true;
    setAltRefreshing(true);
    setAltRefreshError(null);
    try {
      await onChanged();
      if (!activeRef.current) return;
      setAltRefreshSeq((seq) => seq + 1);
    } catch (err) {
      if (!activeRef.current) return;
      setAltRefreshError(
        err instanceof Error ? err.message : t("uiPatterns.loadFailed"),
      );
    } finally {
      altRefreshLock.current = false;
      if (activeRef.current) setAltRefreshing(false);
    }
  }, [onChanged, t]);
  const editAlt = api.home.setImageAlt.useMutation({
    onSuccess: async () => {
      await refreshAfterAlt();
    },
    onSettled: () => {
      editAltLock.current = false;
    },
  });
  const { mutate: saveAlt } = editAlt;
  const handleReloadAlt = useCallback(async () => {
    if (editAltLock.current || altRefreshLock.current) return false;
    altRefreshLock.current = true;
    try {
      await onChanged();
      return true;
    } finally {
      altRefreshLock.current = false;
    }
  }, [onChanged]);
  const handleSaveAlt = useCallback(
    (
      id: string,
      nextAlt: string,
      expectedAlt: string | null,
      callbacks: {
        onSuccess: () => void;
        onError: (err: MutationErrorLike) => void;
      },
    ): boolean => {
      if (editAltLock.current || altRefreshLock.current) return false;
      editAltLock.current = true;
      saveAlt(
        { id, alt: nextAlt, expectedAlt },
        {
          onSuccess: () => {
            editAltLock.current = false;
            callbacks.onSuccess();
          },
          onError: (err) => {
            editAltLock.current = false;
            callbacks.onError(err);
          },
          onSettled: () => {
            editAltLock.current = false;
          },
        },
      );
      return true;
    },
    [saveAlt],
  );

  const upload = async () => {
    const file = fileRef.current?.files?.[0];
    if (!file) return;
    setUploading(true);
    setError(null);
    try {
      const form = new FormData();
      form.append("file", file);
      if (alt.trim()) form.append("alt", alt.trim());
      const res = await fetch("/api/admin/home-images", {
        method: "POST",
        body: form,
      });
      if (!res.ok) {
        const data = (await res.json().catch(() => ({}))) as {
          error?: string;
          code?: string;
        };
        setError(
          formatHomeImageUploadError(
            res.status,
            data.error,
            locale,
            t("admin.landing.images.uploadFailed"),
            data.code,
          ),
        );
        return;
      }
      if (fileRef.current) fileRef.current.value = "";
      setAlt("");
      setUploadRefreshing(true);
      try {
        await onChanged();
        setUploadRefreshFailed(false);
      } catch {
        setUploadRefreshFailed(true);
      } finally {
        setUploadRefreshing(false);
      }
    } catch (e) {
      setError(
        formatHomeImageUploadError(
          null,
          e instanceof Error ? e.message : null,
          locale,
          t("admin.landing.images.uploadFailed"),
        ),
      );
    } finally {
      setUploading(false);
    }
  };

  const copy = (text: string, id: string) => {
    void navigator.clipboard?.writeText(text);
    setCopied(id);
    window.setTimeout(() => setCopied((c) => (c === id ? null : c)), 1500);
  };

  return (
    <div className="space-y-5">
      {!readOnly && (
        <section className="card space-y-3 p-5">
          <h2 className="section-title">
            {t("admin.landing.images.upload.title")}
          </h2>
          <div className="space-y-1">
            <label htmlFor={fileId} className="label">
              {t("admin.landing.images.upload.fileLabel")}
            </label>
            <input
              id={fileId}
              ref={fileRef}
              type="file"
              accept="image/png,image/apng,image/jpeg,image/webp,image/gif"
              aria-describedby={hintId}
              className="block text-sm"
            />
          </div>
          <div className="space-y-1">
            <label htmlFor={altId} className="label">
              {t("admin.landing.images.upload.altLabel")}{" "}
              <FieldRequirement state="optional" />
            </label>
            <input
              id={altId}
              className="input w-full"
              value={alt}
              onChange={(e) => setAlt(e.target.value)}
            />
          </div>
          <div className="flex flex-wrap items-center gap-3">
            <button
              type="button"
              className="btn-primary btn-sm"
              disabled={uploading}
              onClick={upload}
            >
              {uploading
                ? t("admin.landing.images.upload.uploading")
                : t("admin.landing.images.upload.button")}
            </button>
            <span id={hintId} className="muted text-xs">
              {t("admin.landing.images.upload.hint")}
            </span>
            {error && (
              <span role="alert" className="text-xs text-red-600">
                {error}
              </span>
            )}
          </div>
        </section>
      )}

      {uploadRefreshFailed && (
        <InlineNotice
          tone="warning"
          announcement="status"
          action={
            <Button
              size="compact"
              disabled={uploadRefreshing}
              onClick={async () => {
                setUploadRefreshing(true);
                try {
                  await onChanged();
                  setUploadRefreshFailed(false);
                } catch {
                  setUploadRefreshFailed(true);
                } finally {
                  setUploadRefreshing(false);
                }
              }}
            >
              {t("profileCompletion.retryRefresh")}
            </Button>
          }
        >
          {t("profileCompletion.refreshFailed")}
        </InlineNotice>
      )}
      <span role="status" className="sr-only">
        {copied ? t("admin.landing.images.copied") : ""}
      </span>

      {loading && <p className="muted text-sm">{t("admin.landing.loading")}</p>}
      {!loading && !loadError && images.length === 0 && (
        <p className="muted text-sm">{t("admin.landing.images.empty")}</p>
      )}

      <div className="grid grid-cols-1 gap-4 sm:grid-cols-2 lg:grid-cols-3">
        {images.map((img) => (
          <div key={img.id} className="card space-y-2 p-3">
            {/* eslint-disable-next-line @next/next/no-img-element */}
            <img
              src={img.url}
              alt={img.alt ?? ""}
              className="h-36 w-full rounded-md border border-slate-200 object-cover"
            />
            <p className="truncate text-xs text-slate-600">
              {img.alt ?? img.id.slice(0, 8)}
            </p>
            {!readOnly && (
              <ImageAltField
                key={img.id}
                img={img}
                saving={editAlt.isPending || altRefreshing || !!altRefreshError}
                refreshSeq={altRefreshSeq}
                onSave={handleSaveAlt}
                onReload={handleReloadAlt}
              />
            )}
            <p className="muted text-[11px]">
              {new Intl.NumberFormat(locale, {
                style: "unit",
                unit: "kilobyte",
                unitDisplay: "short",
              }).format(Math.max(1, Math.round(img.byteSize / 1024)))}
              {img.createdByName ? ` · ${img.createdByName}` : ""}
            </p>
            <div className="flex flex-col gap-1.5 sm:flex-row sm:flex-wrap sm:items-center sm:justify-between sm:gap-2">
              <div className="flex flex-wrap items-center gap-2">
                <button
                  type="button"
                  className="link text-xs"
                  onClick={() => copy(img.url, `u-${img.id}`)}
                >
                  {copied === `u-${img.id}`
                    ? t("admin.landing.images.copied")
                    : t("admin.landing.images.copyUrl")}
                </button>
                <button
                  type="button"
                  className="link text-xs"
                  onClick={() =>
                    copy(`![${img.alt ?? ""}](${img.url})`, `m-${img.id}`)
                  }
                >
                  {copied === `m-${img.id}`
                    ? t("admin.landing.images.copied")
                    : t("admin.landing.images.copyMarkdown")}
                </button>
              </div>
              {!readOnly && (
                <button
                  type="button"
                  className="link-danger self-start text-xs sm:ms-auto sm:self-center"
                  disabled={review.blocked("images:" + img.id)}
                  onClick={() =>
                    review.open({
                      key: "images:" + img.id,
                      title: t("admin.landing.images.confirmDelete"),
                      description: t("actionReview.imageHelp"),
                      details: <p>{img.alt?.trim() ? img.alt : img.id}</p>,
                      confirmLabel: t("common.delete"),
                      commit: () => del.mutateAsync({ id: img.id }),
                      refresh: () => invalidateAndReport(utils.home.images),
                      approvalId: queuedApprovalId,
                    })
                  }
                >
                  {t("common.delete")}
                </button>
              )}
            </div>
          </div>
        ))}
      </div>
      {altRefreshError && (
        <InlineNotice
          tone="warning"
          announcement="alert"
          action={
            <Button
              variant="secondary"
              size="compact"
              disabled={altRefreshing}
              onClick={() => void refreshAfterAlt()}
            >
              {t("profileCompletion.retryRefresh")}
            </Button>
          }
        >
          {t("profileCompletion.refreshFailed")}
        </InlineNotice>
      )}
    </div>
  );
}

function ImageAltField({
  img,
  saving,
  refreshSeq,
  onSave,
  onReload,
}: {
  img: ImageInfo;
  saving: boolean;
  refreshSeq: number;
  onSave: (
    id: string,
    alt: string,
    expectedAlt: string | null,
    callbacks: {
      onSuccess: () => void;
      onError: (err: MutationErrorLike) => void;
    },
  ) => boolean;
  onReload: () => Promise<boolean>;
}) {
  const t = useTranslations();
  const altInputId = useId();
  const serverAlt = img.alt ?? null;
  // `undefined` follows live `serverAlt`; `string | null` holds our committed value until refetch arrives.
  const [savedAlt, setSavedAlt] = useState<string | null | undefined>(
    undefined,
  );
  // Single state object keeps dirty draft + pinned pre-edit CAS baseline atomically paired.
  const [editState, setEditState] = useState<{
    draft: string;
    expectedAlt: string | null;
  } | null>(null);
  const [prevServerAlt, setPrevServerAlt] = useState(serverAlt);
  const [prevRefreshSeq, setPrevRefreshSeq] = useState(refreshSeq);
  const [cardError, setCardError] = useState<MutationErrorLike>(null);
  const [reloading, setReloading] = useState(false);
  const [reloadError, setReloadError] = useState<string | null>(null);
  const reloadLock = useRef(false);
  const activeRef = useRef(true);
  useEffect(() => {
    activeRef.current = true;
    return () => {
      activeRef.current = false;
    };
  }, []);

  if (prevServerAlt !== serverAlt || prevRefreshSeq !== refreshSeq) {
    setPrevServerAlt(serverAlt);
    setPrevRefreshSeq(refreshSeq);
    // Clearing savedAlt when a post-save refresh completes handles A -> B -> A round-trips cleanly.
    if (savedAlt !== undefined) setSavedAlt(undefined);
  }
  const baselineAlt = savedAlt !== undefined ? savedAlt : serverAlt;
  const baselineText = baselineAlt ?? "";
  const value = editState !== null ? editState.draft : baselineText;
  const isConflict =
    (cardError?.data?.code === "CONFLICT" ||
      cardError?.data?.code === "NOT_FOUND") &&
    !cardError.data.approvalId;

  const handleReload = async () => {
    if (reloading || saving || reloadLock.current) return;
    reloadLock.current = true;
    setReloading(true);
    setReloadError(null);
    try {
      const reloaded = await onReload();
      if (!activeRef.current || !reloaded) return;
      setEditState(null);
      setSavedAlt(undefined);
      setCardError(null);
    } catch (err) {
      if (!activeRef.current) return;
      setReloadError(
        err instanceof Error ? err.message : t("uiPatterns.loadFailed"),
      );
    } finally {
      reloadLock.current = false;
      if (activeRef.current) setReloading(false);
    }
  };

  return (
    <form
      className="space-y-1.5"
      onSubmit={(e) => {
        e.preventDefault();
        if (saving || reloading || reloadLock.current) return;
        const submitted = value;
        const expectedAlt =
          editState !== null ? editState.expectedAlt : baselineAlt;
        const admitted = onSave(img.id, submitted, expectedAlt, {
          onSuccess: () => {
            if (!activeRef.current) return;
            const committedAlt = submitted.trim() || null;
            setCardError(null);
            setReloadError(null);
            setSavedAlt(committedAlt);
            setEditState((current) =>
              current === null || current.draft === submitted
                ? null
                : { draft: current.draft, expectedAlt: committedAlt },
            );
          },
          onError: (err) => {
            if (!activeRef.current) return;
            setCardError(err);
          },
        });
        if (!admitted) return;
        setEditState((current) => current ?? { draft: submitted, expectedAlt });
        setReloadError(null);
      }}
    >
      <label htmlFor={altInputId} className="label text-xs">
        {t("admin.landing.images.upload.altLabel")}
      </label>
      <div className="flex flex-wrap items-center gap-2">
        <input
          id={altInputId}
          className="input min-w-0 flex-1"
          name="alt"
          value={value}
          disabled={reloading}
          onChange={(e) => {
            const next = e.target.value;
            if (next === baselineText && !isConflict) {
              setEditState(null);
            } else {
              setEditState((current) => ({
                draft: next,
                expectedAlt:
                  current !== null ? current.expectedAlt : baselineAlt,
              }));
            }
          }}
          maxLength={300}
        />
        <button className="btn-secondary btn-sm" disabled={saving || reloading}>
          {t("common.save")}
        </button>
      </div>
      <MutationFeedback
        error={cardError}
        onReload={() => void handleReload()}
        reloadLabel={t("academics.reload")}
        reloading={reloading}
        reloadError={reloadError}
        busy={saving}
      />
    </form>
  );
}

// ---------------------------------------------------------------------------
// Tab — expandable sections (accordion panels)
// ---------------------------------------------------------------------------

type SectionRow = {
  id: string;
  sortOrder: number;
  published: boolean;
  openByDefault: boolean;
  mode: "INLINE" | "PAGE";
  slug: string | null;
  createdByName: string | null;
  createdAt: Date;
  updatedAt: Date;
  translations: TranslationRow[];
};

function SectionsManager({
  images,
  readOnly,
}: {
  images: ImageInfo[];
  readOnly: boolean;
}) {
  const t = useTranslations();
  const uiLocale = useSafeLocale();
  const sections = api.home.sections.useQuery();
  const denied = useSessionAccessDenied({
    ...sections,
    denialKey: "landing-sections",
    queryKey: trpcQueryKey(api.home.sections, ["home", "sections"]),
  });
  useLandingScene("sections", { ready: !!sections.data, denied, scope: "" });
  const utils = api.useUtils();
  const activeRef = useRef(true);
  useEffect(() => {
    activeRef.current = true;
    return () => {
      activeRef.current = false;
    };
  }, []);
  const refresh = () =>
    refreshFresh({
      fetch:
        typeof utils.home.sections.fetch === "function"
          ? () => utils.home.sections.fetch(undefined, { staleTime: 0 })
          : undefined,
      refetch:
        typeof sections.refetch === "function"
          ? () => sections.refetch({ throwOnError: true })
          : undefined,
      invalidate: () => invalidateAndReport(utils.home.sections),
    });

  const [title, setTitle] = useState("");
  const [body, setBody] = useState("");
  const [createRefreshFailed, setCreateRefreshFailed] = useState(false);
  const [createRefreshing, setCreateRefreshing] = useState(false);
  const newTitleId = useId();
  const newBodyId = useId();
  const validationText = useTranslations("formValidation");
  const {
    formRef: createSectionRef,
    attempted: createAttempted,
    markAttempted: markCreateAttempted,
    resetValidation: resetCreateValidation,
  } = useFormValidation<HTMLElement>();
  const recoverSectionCreateRefresh = async () => {
    setCreateRefreshing(true);
    try {
      await refresh();
      setCreateRefreshFailed(false);
    } catch {
      setCreateRefreshFailed(true);
    } finally {
      setCreateRefreshing(false);
    }
  };
  const create = api.home.createSection.useMutation({
    onSuccess: () => {
      setTitle("");
      setBody("");
      resetCreateValidation();
      void recoverSectionCreateRefresh();
    },
  });
  const reorderLock = useRef(false);
  const reorderSyncLock = useRef(false);
  const reorderReloadLock = useRef(false);
  const [reorderSyncing, setReorderSyncing] = useState(false);
  const [reorderRefreshError, setReorderRefreshError] = useState<string | null>(
    null,
  );
  const [reorderReloading, setReorderReloading] = useState(false);
  const [reorderReloadError, setReorderReloadError] = useState<string | null>(
    null,
  );
  const syncSections = async () => {
    if (
      !activeRef.current ||
      reorderSyncLock.current ||
      reorderReloadLock.current
    )
      return;
    reorderSyncLock.current = true;
    setReorderSyncing(true);
    setReorderRefreshError(null);
    try {
      await refresh();
    } catch (error) {
      if (!activeRef.current) return;
      setReorderRefreshError(
        error instanceof Error ? error.message : t("uiPatterns.loadFailed"),
      );
    } finally {
      reorderSyncLock.current = false;
      if (activeRef.current) setReorderSyncing(false);
    }
  };
  const reorder = api.home.reorderSections.useMutation({
    onSuccess: async () => {
      await syncSections();
    },
    onSettled: () => {
      reorderLock.current = false;
    },
  });
  const reloadSectionsOrder = async () => {
    if (
      reorderReloading ||
      reorder.isPending ||
      reorderLock.current ||
      reorderSyncLock.current ||
      reorderReloadLock.current
    )
      return;
    reorderReloadLock.current = true;
    setReorderReloading(true);
    setReorderReloadError(null);
    try {
      await refresh();
      if (!activeRef.current) return;
      reorder.reset?.();
      setReorderRefreshError(null);
    } catch (error) {
      if (!activeRef.current) return;
      setReorderReloadError(
        error instanceof Error ? error.message : t("uiPatterns.loadFailed"),
      );
    } finally {
      reorderReloadLock.current = false;
      if (activeRef.current) setReorderReloading(false);
    }
  };

  const list = (sections.data ?? []) as SectionRow[];
  const reorderBusy =
    reorder.isPending ||
    reorderSyncing ||
    !!reorderRefreshError ||
    reorderReloading ||
    isStaleConflictError(reorder.error);
  const move = (id: string, dir: "up" | "down") => {
    if (
      readOnly ||
      reorderBusy ||
      reorderLock.current ||
      reorderSyncLock.current ||
      reorderReloadLock.current
    )
      return;
    const expectedIds = list.map((s) => s.id);
    const ids = [...expectedIds];
    const i = ids.indexOf(id);
    const j = dir === "up" ? i - 1 : i + 1;
    if (i < 0 || j < 0 || j >= ids.length) return;
    const swap = ids[i]!;
    ids[i] = ids[j]!;
    ids[j] = swap;
    reorderLock.current = true;
    setReorderReloadError(null);
    reorder.mutate({ ids, expectedIds });
  };

  if (denied) return <p role="alert">{t("uiPatterns.loadFailed")}</p>;
  return (
    <div className="space-y-5">
      {!readOnly && (
        <section ref={createSectionRef} className="card space-y-3 p-5">
          <h2 className="section-title">
            {t("admin.landing.sections.new.title")}
          </h2>
          <div className="space-y-1">
            <label htmlFor={newTitleId} className="label">
              {t("admin.landing.sections.new.titleLabel")}
            </label>
            <input
              id={newTitleId}
              className="input w-full"
              value={title}
              aria-invalid={
                createAttempted && !title.trim() ? true : undefined
              }
              aria-describedby={
                createAttempted && !title.trim()
                  ? "landing-section-title-error"
                  : undefined
              }
              onChange={(e) => setTitle(e.target.value)}
              placeholder={t("admin.landing.sections.new.titlePlaceholder")}
            />
            <FieldError id="landing-section-title-error">
              {createAttempted && !title.trim()
                ? validationText("titleRequired")
                : null}
            </FieldError>
          </div>
          <div className="space-y-1">
            <label htmlFor={newBodyId} className="label">
              {t("admin.landing.sections.new.bodyLabel")}
            </label>
            <textarea
              id={newBodyId}
              className="textarea w-full font-mono text-base lg:text-xs"
              rows={4}
              value={body}
              onChange={(e) => setBody(e.target.value)}
              placeholder={t("admin.landing.sections.new.bodyPlaceholder")}
            />
          </div>
          <div className="flex items-center gap-3">
            <button
              type="button"
              className="btn-primary btn-sm"
              disabled={create.isPending}
              onClick={() => {
                if (!title.trim()) {
                  markCreateAttempted();
                  return;
                }
                resetCreateValidation();
                create.mutate({ title: title.trim(), body });
              }}
            >
              {t("admin.landing.sections.new.create")}
            </button>
            {create.error?.data?.approvalId && (
              <InlineNotice tone="warning" announcement="status">
                {t("approvals.queuedBody")}
              </InlineNotice>
            )}
            {create.error && !create.error.data?.approvalId && (
              <span role="alert" className="text-sm text-red-600">
                {localizeAccountErrorOrFallback(
                  create.error.message,
                  uiLocale,
                  formatClientError(create.error, (key) => t(key)),
                )}
              </span>
            )}
          </div>
          {createRefreshFailed && (
            <InlineNotice
              tone="warning"
              announcement="status"
              action={
                <Button
                  size="compact"
                  disabled={createRefreshing}
                  onClick={() => void recoverSectionCreateRefresh()}
                >
                  {t("profileCompletion.retryRefresh")}
                </Button>
              }
            >
              {t("profileCompletion.refreshFailed")}
            </InlineNotice>
          )}
        </section>
      )}

      {!readOnly && (
        <MutationFeedback
          error={reorder.error}
          onReload={() => void reloadSectionsOrder()}
          reloading={reorderReloading}
          reloadError={reorderReloadError}
          refreshError={reorderRefreshError}
          refreshing={reorderSyncing}
          onRetryRefresh={() => void syncSections()}
          busy={reorder.isPending}
        />
      )}
      {sections.isLoading && (
        <p className="muted text-sm">{t("admin.landing.loading")}</p>
      )}
      {!sections.isLoading && sections.error && (
        <StatePanel
          kind="error"
          title={t("uiPatterns.loadFailed")}
          action={
            <Button onClick={() => void sections.refetch()}>
              {t("uiPatterns.retry")}
            </Button>
          }
        />
      )}
      {!sections.isLoading && !sections.error && list.length === 0 && (
        <p className="muted text-sm">{t("admin.landing.sections.empty")}</p>
      )}
      {list.map((section, i) => (
        <SectionCard
          key={section.id}
          section={section}
          images={images}
          readOnly={readOnly}
          readSlug={async (id) => {
            const data = await refreshFresh({
              fetch:
                typeof utils.home.sections.fetch === "function"
                  ? () => utils.home.sections.fetch(undefined, { staleTime: 0 })
                  : undefined,
              refetch:
                typeof sections.refetch === "function"
                  ? () => sections.refetch({ throwOnError: true })
                  : undefined,
            });
            const record = data?.find((item) => item.id === id);
            if (!record || typeof record.slug !== "string") {
              throw new Error("The saved page address could not be read.");
            }
            return { slug: record.slug, updatedAt: record.updatedAt };
          }}
          onChanged={refresh}
          onMove={move}
          canUp={i > 0}
          canDown={i < list.length - 1}
          moving={reorderBusy}
        />
      ))}
    </div>
  );
}

type SlugRecord = { slug: string; updatedAt: Date };

function SectionCard({
  section,
  images,
  readOnly,
  readSlug,
  onChanged,
  onMove,
  canUp,
  canDown,
  moving,
}: {
  section: SectionRow;
  images: ImageInfo[];
  readOnly: boolean;
  readSlug: (id: string) => Promise<SlugRecord>;
  onChanged: () => Promise<unknown>;
  onMove: (id: string, dir: "up" | "down") => void;
  canUp: boolean;
  canDown: boolean;
  moving: boolean;
}) {
  const t = useTranslations();
  const review = useLandingReview();
  const utils = api.useUtils();
  const activeRef = useRef(true);
  useEffect(() => {
    activeRef.current = true;
    return () => {
      activeRef.current = false;
    };
  }, []);
  const submitLock = useRef(false);
  const syncLock = useRef(false);
  const reloadLock = useRef(false);
  const [syncing, setSyncing] = useState(false);
  const [refreshError, setRefreshError] = useState<string | null>(null);
  const [reloading, setReloading] = useState(false);
  const [reloadError, setReloadError] = useState<string | null>(null);
  const syncSection = async () => {
    if (!activeRef.current || syncLock.current || reloadLock.current) return;
    syncLock.current = true;
    setSyncing(true);
    setRefreshError(null);
    try {
      await onChanged();
    } catch (error) {
      if (!activeRef.current) return;
      setRefreshError(
        error instanceof Error ? error.message : t("uiPatterns.loadFailed"),
      );
    } finally {
      syncLock.current = false;
      if (activeRef.current) setSyncing(false);
    }
  };
  const update = api.home.updateSection.useMutation({
    onSuccess: async () => {
      await syncSection();
    },
    onSettled: () => {
      submitLock.current = false;
    },
  });
  const del = api.home.deleteSection.useMutation();
  const owner = useLandingIntent();
  const saveTr = api.home.setSectionTranslation.useMutation({ retry: false });
  const removeTr = api.home.removeSectionTranslation.useMutation();
  const updateBusy =
    update.isPending ||
    syncing ||
    !!refreshError ||
    reloading ||
    isStaleConflictError(update.error);
  const runUpdate = (patch: {
    published?: boolean;
    openByDefault?: boolean;
    mode?: "INLINE" | "PAGE";
  }) => {
    if (
      readOnly ||
      updateBusy ||
      submitLock.current ||
      syncLock.current ||
      reloadLock.current
    )
      return;
    submitLock.current = true;
    setReloadError(null);
    update.mutate({
      id: section.id,
      ...patch,
      expectedUpdatedAt: section.updatedAt,
    });
  };
  const reloadSection = async () => {
    if (
      reloading ||
      update.isPending ||
      submitLock.current ||
      syncLock.current ||
      reloadLock.current
    )
      return;
    reloadLock.current = true;
    setReloading(true);
    setReloadError(null);
    try {
      await onChanged();
      if (!activeRef.current) return;
      update.reset?.();
      setRefreshError(null);
    } catch (error) {
      if (!activeRef.current) return;
      setReloadError(
        error instanceof Error ? error.message : t("uiPatterns.loadFailed"),
      );
    } finally {
      reloadLock.current = false;
      if (activeRef.current) setReloading(false);
    }
  };

  const en = section.translations.find((tr) => tr.locale === "en");
  const heading =
    en?.title ??
    section.translations[0]?.title ??
    t("admin.landing.sections.untitled");

  return (
    <section className="card space-y-4 p-5">
      <div className="flex flex-wrap items-start justify-between gap-3">
        <div className="flex flex-wrap items-center gap-2">
          <h3 className="text-base font-semibold text-slate-900">{heading}</h3>
          <span className={section.published ? "badge-green" : "badge-slate"}>
            {section.published
              ? t("admin.landing.sections.statusVisible")
              : t("admin.landing.sections.statusHidden")}
          </span>
        </div>
        {!readOnly && (
          <div className="flex flex-wrap items-center gap-2">
            <button
              type="button"
              className="btn-secondary btn-sm"
              aria-label={`${t("admin.landing.sections.actions.moveUp")} (${heading})`}
              disabled={!canUp || moving}
              onClick={() => onMove(section.id, "up")}
            >
              ↑
            </button>
            <button
              type="button"
              className="btn-secondary btn-sm"
              aria-label={`${t("admin.landing.sections.actions.moveDown")} (${heading})`}
              disabled={!canDown || moving}
              onClick={() => onMove(section.id, "down")}
            >
              ↓
            </button>
            <button
              type="button"
              className="btn-secondary btn-sm"
              disabled={updateBusy}
              onClick={() => runUpdate({ published: !section.published })}
            >
              {section.published
                ? t("admin.landing.sections.actions.hide")
                : t("admin.landing.sections.actions.show")}
            </button>
            {section.mode === "INLINE" && (
              <label className="flex min-h-11 items-center gap-1.5 text-xs text-slate-600 lg:min-h-8">
                <input
                  type="checkbox"
                  checked={section.openByDefault}
                  disabled={updateBusy}
                  onChange={(e) =>
                    runUpdate({ openByDefault: e.target.checked })
                  }
                />
                {t("admin.landing.sections.actions.expanded")}
              </label>
            )}
            <button
              type="button"
              className="link-danger text-xs"
              disabled={review.blocked("sections:" + section.id)}
              onClick={() =>
                review.open({
                  key: "sections:" + section.id,
                  title: t("admin.landing.sections.actions.confirmDelete"),
                  description: t("actionReview.contentHelp"),
                  details: <p>{heading}</p>,
                  confirmLabel: t("common.delete"),
                  commit: () => del.mutateAsync({ id: section.id }),
                  refresh: () => invalidateAndReport(utils.home.sections),
                  approvalId: queuedApprovalId,
                })
              }
            >
              {t("common.delete")}
            </button>
          </div>
        )}
      </div>

      {!readOnly && (
        <div className="space-y-2 border-t border-slate-100 pt-3 text-xs">
          <div className="flex flex-wrap items-center gap-3">
            <label className="flex items-center gap-2">
              <span className="muted">
                {t("admin.landing.sections.mode.label")}
              </span>
              <select
                className="select field-auto"
                value={section.mode}
                disabled={updateBusy}
                onChange={(e) =>
                  runUpdate({ mode: e.target.value as "INLINE" | "PAGE" })
                }
              >
                <option value="INLINE">
                  {t("admin.landing.sections.mode.inline")}
                </option>
                <option value="PAGE">
                  {t("admin.landing.sections.mode.page")}
                </option>
              </select>
            </label>
            {section.mode === "PAGE" && (
              <SlugField
                key={section.id}
                section={section}
                readSlug={readSlug}
              />
            )}
          </div>
          <MutationFeedback
            error={update.error}
            onReload={() => void reloadSection()}
            reloading={reloading}
            reloadError={reloadError}
            refreshError={refreshError}
            refreshing={syncing}
            onRetryRefresh={() => void syncSection()}
            busy={update.isPending}
          />
        </div>
      )}

      <LocalizedTranslations
        recordKey={`sections:${section.id}`}
        recordTitle={heading}
        translations={section.translations}
        images={images}
        readOnly={readOnly}
        onSave={(locale, title, body) => {
          if (owner.blocked) return;
          void owner.submit(
            "home.setSectionTranslation",
            { sectionId: section.id, locale, title, body },
            (input) => saveTr.mutateAsync(input),
            {
              onAccepted: async (_receipt, { synchronize }) => {
                if (synchronize)
                  await synchronizeLandingText(
                    owner,
                    utils.home.sections,
                    undefined,
                    resolveTrpcQueryKey(api.home.sections, undefined),
                  );
              },
            },
          );
        }}
        saving={owner.blocked}
        saveError={saveTr.error?.message}
        onRemove={(locale) =>
          removeTr.mutateAsync({ sectionId: section.id, locale })
        }
        onRemoved={() => invalidateAndReport(utils.home.sections)}
        removing={removeTr.isPending}
      />
    </section>
  );
}

/** An accepted slug can be collision-suffixed by the server. Only its owned fresh
 * read acknowledges that submission; an intervening edit keeps its own revision and
 * pins its captured updatedAt baseline across background refreshes and conflicts. */
function useSlugDraft(
  saved: string,
  savedUpdatedAt: Date,
  write: (slug: string, expectedUpdatedAt: Date) => Promise<unknown>,
  read: () => Promise<SlugRecord>,
  onResetError?: () => void,
) {
  const [draft, setDraft] = useState<{
    value: string;
    revision: number;
    expectedUpdatedAt: Date;
    acknowledged?: boolean;
  } | null>(null);
  const savedUpdatedAtRef = useRef(savedUpdatedAt);
  useLayoutEffect(() => {
    savedUpdatedAtRef.current = savedUpdatedAt;
  }, [savedUpdatedAt]);
  const activeRef = useRef(true);
  useEffect(() => {
    activeRef.current = true;
    return () => {
      activeRef.current = false;
    };
  }, []);
  const revision = useRef(0);
  const acknowledged = useRef<number | null>(null);
  const admitted = useRef(false);
  const accepted = useRef<{ revision: number; slug: string } | null>(null);
  const reading = useRef(false);
  const reloadingRef = useRef(false);
  const [busy, setBusy] = useState(false);
  const [needsRefresh, setNeedsRefresh] = useState(false);
  const [reloading, setReloading] = useState(false);
  const [reloadError, setReloadError] = useState<string | null>(null);
  if (
    draft?.acknowledged &&
    draft.value === saved &&
    savedUpdatedAt.getTime() >= draft.expectedUpdatedAt.getTime()
  ) {
    setDraft(null);
  }
  const value = draft?.value ?? saved;
  const change = (next: string) => {
    const nextRevision = ++revision.current;
    setDraft((current) => ({
      value: next,
      revision: nextRevision,
      expectedUpdatedAt: current?.expectedUpdatedAt ?? savedUpdatedAtRef.current,
    }));
  };
  const refresh = async () => {
    const receipt = accepted.current;
    if (!receipt || reading.current) return;
    reading.current = true;
    setBusy(true);
    try {
      const canonical = await read();
      if (!activeRef.current) return;
      if (revision.current === receipt.revision)
        acknowledged.current = receipt.revision;
      const matchesOwnSave =
        canonical.slug === receipt.slug ||
        canonical.slug.startsWith(`${receipt.slug}-`);
      setDraft((current) => {
        if (!current) return null;
        if (current.revision === receipt.revision) {
          return {
            value: canonical.slug,
            revision: receipt.revision,
            expectedUpdatedAt: canonical.updatedAt,
            acknowledged: true,
          };
        }
        // Only adopt the canonical post-save timestamp onto an intervening edit
        // if the server reflects our own save (exact or collision-suffixed);
        // otherwise keep the older baseline so the next blur detects CONFLICT.
        return matchesOwnSave
          ? {
              ...current,
              expectedUpdatedAt: canonical.updatedAt,
            }
          : current;
      });
      accepted.current = null;
      admitted.current = false;
      setNeedsRefresh(false);
    } catch {
      // The write already succeeded. Reblur and Retry may only recover its read.
    } finally {
      reading.current = false;
      if (activeRef.current) setBusy(false);
    }
  };
  const reload = async () => {
    if (admitted.current || reading.current || reloadingRef.current) return;
    reloadingRef.current = true;
    setReloading(true);
    setReloadError(null);
    try {
      await read();
      if (!activeRef.current) return;
      acknowledged.current = null;
      setDraft(null);
      setNeedsRefresh(false);
      onResetError?.();
    } catch (error) {
      if (!activeRef.current) return;
      setReloadError(error instanceof Error ? error.message : "");
    } finally {
      reloadingRef.current = false;
      if (activeRef.current) setReloading(false);
    }
  };
  const commit = async () => {
    if (
      admitted.current ||
      reloadingRef.current ||
      acknowledged.current === revision.current
    )
      return;
    const clean = value
      .toLowerCase()
      .replace(/[^a-z0-9]+/g, "-")
      .replace(/^-+|-+$/g, "");
    const submittedRevision = ++revision.current;
    const expectedAt = draft?.expectedUpdatedAt ?? savedUpdatedAtRef.current;
    setDraft({
      value: clean,
      revision: submittedRevision,
      expectedUpdatedAt: expectedAt,
    });
    if (clean === saved) {
      setDraft(null);
      return;
    }
    if (!clean) return;
    admitted.current = true;
    setBusy(true);
    setReloadError(null);
    try {
      await write(clean, expectedAt);
    } catch {
      admitted.current = false;
      if (activeRef.current) setBusy(false);
      return;
    }
    accepted.current = { revision: submittedRevision, slug: clean };
    if (activeRef.current) setNeedsRefresh(true);
    await refresh();
  };
  return {
    value,
    change,
    commit,
    refresh,
    reload,
    busy,
    needsRefresh,
    reloading,
    reloadError,
  };
}

/** Slug editor for a PAGE-mode section (sanitizes on blur; links to the live detail page). */
function SlugField({
  section,
  readSlug,
}: {
  section: SectionRow;
  readSlug: (id: string) => Promise<SlugRecord>;
}) {
  const t = useTranslations();
  const locale = useSafeLocale();
  const inputId = useId();
  const guidanceId = useId();
  const recoveryId = useId();
  const reloadBtnRef = useRef<HTMLButtonElement>(null);
  const update = api.home.updateSection.useMutation();
  const slug = useSlugDraft(
    section.slug ?? "",
    section.updatedAt,
    (value, expectedUpdatedAt) =>
      update.mutateAsync({ id: section.id, slug: value, expectedUpdatedAt }),
    () => readSlug(section.id),
    () => update.reset?.(),
  );
  const showRecovery = slug.needsRefresh && !slug.busy;
  const isConflict =
    update.error?.data?.code === "CONFLICT" && !update.error.data.approvalId;
  const isNotFound =
    update.error?.data?.code === "NOT_FOUND" && !update.error.data.approvalId;

  return (
    <span className="flex flex-wrap items-center gap-1.5">
      <label htmlFor={inputId} className="muted">
        {t("admin.landing.pageAddress")}
      </label>
      <span className="muted">/p/</span>
      <input
        id={inputId}
        className="input field-auto min-w-32"
        value={slug.value}
        disabled={slug.reloading}
        placeholder={t("admin.landing.sections.slug.placeholder")}
        onChange={(e) => slug.change(e.target.value)}
        aria-describedby={
          showRecovery ? `${guidanceId} ${recoveryId}` : guidanceId
        }
        onBlur={(e) => {
          if (reloadBtnRef.current && e.relatedTarget === reloadBtnRef.current)
            return;
          void slug.commit();
        }}
      />
      <span id={guidanceId} className="muted text-xs">
        {t("saveBoundary.blur")}
      </span>
      {section.slug && (
        <a
          href={`/p/${section.slug}`}
          target="_blank"
          rel="noopener noreferrer"
          className="link"
        >
          {t("admin.landing.sections.viewPage")} ↗
        </a>
      )}
      {showRecovery && (
        <span role="alert" className="text-xs">
          {/* This recovers the canonical read; the accepted write must stay distinct. */}
          <span id={recoveryId}>{t("admin.landing.addressRefreshFailed")}</span>{" "}
          <button
            type="button"
            className="link control-compact"
            onClick={() => void slug.refresh()}
          >
            {t("admin.landing.refreshAddress")}
          </button>
        </span>
      )}
      {update.error?.data?.approvalId && (
        <span role="status" className="text-amber-700">
          {t("approvals.queuedBody")}
        </span>
      )}
      {update.error && !update.error.data?.approvalId && (
        <span
          role={slug.reloadError !== null ? "status" : "alert"}
          className="flex flex-wrap items-center gap-2 text-red-600"
        >
          <span>
            {localizeAccountErrorOrFallback(
              update.error.message,
              locale,
              isNotFound
                ? t("errorRecovery.notFound")
                : isConflict
                  ? t("errorRecovery.conflict")
                  : t("errorRecovery.generic"),
            )}
          </span>
          {(isConflict || isNotFound) && (
            <button
              ref={reloadBtnRef}
              type="button"
              className="btn-secondary control-compact"
              disabled={slug.reloading || slug.busy}
              onMouseDown={(e) => e.preventDefault()}
              onClick={() => void slug.reload()}
            >
              {t("academics.reload")}
            </button>
          )}
        </span>
      )}
      {slug.reloadError !== null && (
        <span role="alert" className="text-red-600">
          {localizeAccountErrorOrFallback(
            slug.reloadError,
            locale,
            t("uiPatterns.loadFailed"),
          )}
        </span>
      )}
    </span>
  );
}

// ---------------------------------------------------------------------------
// Tab — page layout (block builder)
// ---------------------------------------------------------------------------

function newBlockId(): string {
  if (typeof crypto !== "undefined" && "randomUUID" in crypto)
    return crypto.randomUUID();
  return `b_${Date.now()}_${Math.floor(Math.random() * 1e6)}`;
}

/** Which editor tab owns a system block's content. */
const SYSTEM_BLOCK_TAB: Record<string, string> = {
  HERO: "content",
  FEATURES: "content",
  SECTIONS: "sections",
  NEWS: "news",
};

function makeContentBlock(
  type: (typeof CONTENT_BLOCK_TYPES)[number],
): LeafBlock {
  switch (type) {
    case "IMAGE":
      return { id: newBlockId(), type: "IMAGE", imageId: "", width: "wide" };
    case "BUTTONS":
      return {
        id: newBlockId(),
        type: "BUTTONS",
        align: "left",
        buttons: [{ label: {}, href: "", style: "primary" }],
      };
    case "RICH_TEXT":
    default:
      return { id: newBlockId(), type: "RICH_TEXT", align: "left", text: {} };
  }
}

function makeColumnsBlock(count: number): Block {
  const n = Math.min(4, Math.max(1, count));
  return {
    id: newBlockId(),
    type: "COLUMNS",
    columns: Array.from({ length: n }, () => [] as LeafBlock[]),
  };
}

function richTextLeaf(text: string): LeafBlock {
  return {
    id: newBlockId(),
    type: "RICH_TEXT",
    align: "center",
    text: { en: text },
  };
}

/** Predefined block stacks the editor can drop in at once. */
function makePreset(name: string): Block[] {
  if (name === "cta") {
    return [
      {
        id: newBlockId(),
        type: "RICH_TEXT",
        align: "center",
        text: { en: "## Ready to get started?" },
      },
      {
        id: newBlockId(),
        type: "BUTTONS",
        align: "center",
        buttons: [
          {
            label: { en: "Request a tutor" },
            href: "/tutee",
            style: "primary",
          },
        ],
      },
    ];
  }
  if (name === "cards3") {
    return [
      {
        id: newBlockId(),
        type: "COLUMNS",
        card: true,
        columns: [
          [richTextLeaf("**Card one**\n\nA short description.")],
          [richTextLeaf("**Card two**\n\nA short description.")],
          [richTextLeaf("**Card three**\n\nA short description.")],
        ],
      },
    ];
  }
  return [];
}

type LayoutEditorProps = {
  images: ImageInfo[];
  readOnly: boolean;
  /** Block container: "landing" or "page:<id>". */
  owner?: string;
  /** Hide the system blocks for custom pages. */
  contentOnly?: boolean;
};

function jsonValuesEqual(a: unknown, b: unknown): boolean {
  if (Object.is(a, b)) return true;
  if (
    typeof a !== "object" ||
    a === null ||
    typeof b !== "object" ||
    b === null
  ) {
    return false;
  }
  if (Array.isArray(a) || Array.isArray(b)) {
    if (!Array.isArray(a) || !Array.isArray(b) || a.length !== b.length)
      return false;
    for (let i = 0; i < a.length; i++) {
      if (!jsonValuesEqual(a[i], b[i])) return false;
    }
    return true;
  }
  const aObj = a as Record<string, unknown>;
  const bObj = b as Record<string, unknown>;
  for (const key of Object.keys(aObj)) {
    const av = aObj[key];
    const bv = bObj[key];
    if (av === undefined && bv === undefined) continue;
    if (!jsonValuesEqual(av, bv)) return false;
  }
  for (const key of Object.keys(bObj)) {
    if (bObj[key] !== undefined && aObj[key] === undefined) return false;
  }
  return true;
}

export function LayoutEditor(props: LayoutEditorProps) {
  // A different document cannot inherit an old draft or late save callback.
  return <LayoutEditorSession key={props.owner ?? "landing"} {...props} />;
}

function LayoutEditorSession({
  images,
  readOnly,
  owner = "landing",
  contentOnly = false,
}: LayoutEditorProps) {
  const t = useTranslations();
  const addBlockId = useId();
  const languages = api.i18n.languages.useQuery();
  const layout = api.home.layout.useQuery({ owner });
  const denied = useSessionAccessDenied(
    {
      ...layout,
      denialKey: `landing-layout:${owner}`,
      queryKey: trpcQueryKey(api.home.layout, ["home", "layout"], { owner }),
    },
    {
      ...languages,
      denialKey: `landing-layout-languages:${owner}`,
      queryKey: trpcQueryKey(api.i18n.languages, ["i18n", "languages"]),
    },
  );
  const utils = api.useUtils();
  const save = api.home.setLayout.useMutation();
  const saveLock = useRef(false);
  const refreshLock = useRef(false);
  const reloadLock = useRef(false);
  const activeRef = useRef(true);
  useEffect(() => {
    activeRef.current = true;
    return () => {
      activeRef.current = false;
    };
  }, []);
  const pendingSubmittedRef = useRef<Block[] | null>(null);
  const [refreshing, setRefreshing] = useState(false);
  const [needsRefresh, setNeedsRefresh] = useState(false);
  const [refreshError, setRefreshError] = useState<string | null>(null);
  const [reloading, setReloading] = useState(false);
  const [reloadError, setReloadError] = useState<string | null>(null);
  const saveConflictRef = useRef(false);
  const needsRefreshRef = useRef(false);
  useLayoutEffect(() => {
    saveConflictRef.current =
      !!save.error &&
      !save.error.data?.approvalId &&
      (save.error.data?.code === "CONFLICT" ||
        save.error.data?.code === "NOT_FOUND");
    needsRefreshRef.current = needsRefresh;
  }, [save.error, needsRefresh]);
  const [locale, setLocale] = useSessionViewState({
    id: "landing.layout.locale.v1",
    scope: owner,
    initialState: "en",
    parse: viewEnum((languages.data ?? []).map((language) => language.code)),
    enabled: !denied,
    restoreReady: !!languages.data,
  });
  useLandingScene(
    "layout",
    { ready: !!layout.data && !!languages.data, denied, scope: locale },
    owner === "landing",
  );

  // Untouched content follows the read. The first edit captures both its baseline blocks
  // and its exact expectedUpdatedAt (including null when unconfigured); background refreshes
  // cannot replace that draft, redefine dirty state, or overwrite the pinned timestamp.
  const savedBlocks = useMemo(
    () => layout.data?.blocks ?? [],
    [layout.data?.blocks],
  );
  const savedUpdatedAt = layout.data?.updatedAt ?? null;
  const savedRef = useRef<{ blocks: Block[]; updatedAt: Date | null }>({
    blocks: savedBlocks,
    updatedAt: savedUpdatedAt,
  });
  useLayoutEffect(() => {
    savedRef.current = { blocks: savedBlocks, updatedAt: savedUpdatedAt };
  }, [savedBlocks, savedUpdatedAt]);
  const [draft, setDraft] = useState<{
    blocks: Block[];
    baseline: Block[];
    expectedUpdatedAt: Date | null;
  } | null>(null);
  const blocks = draft?.blocks ?? layout.data?.blocks;
  const setBlocks = useCallback(
    (updater: (prev: Block[]) => Block[]) => {
      setDraft((current) => {
        const prev = current?.blocks ?? savedRef.current.blocks;
        const baseline = current?.baseline ?? savedRef.current.blocks;
        const expectedUpdatedAt =
          current !== null
            ? current.expectedUpdatedAt
            : savedRef.current.updatedAt;
        const next = updater(prev);
        if (next === prev) return current;
        if (
          jsonValuesEqual(next, baseline) &&
          jsonValuesEqual(next, savedRef.current.blocks) &&
          !saveConflictRef.current &&
          !needsRefreshRef.current
        ) {
          return null;
        }
        return { blocks: next, baseline, expectedUpdatedAt };
      });
    },
    [setDraft],
  );
  const dirty = useMemo(
    () => draft !== null && !jsonValuesEqual(draft.baseline, draft.blocks),
    [draft],
  );
  useUnsavedChangesGuard(dirty);
  const updateAt = useCallback(
    (i: number, block: Block) =>
      setBlocks((prev) => prev.map((b, idx) => (idx === i ? block : b))),
    [setBlocks],
  );
  const removeAt = useCallback(
    (i: number) => setBlocks((prev) => prev.filter((_, idx) => idx !== i)),
    [setBlocks],
  );
  const moveAt = useCallback(
    (i: number, dir: "up" | "down") =>
      setBlocks((prev) => {
        const j = dir === "up" ? i - 1 : i + 1;
        if (j < 0 || j >= prev.length) return prev;
        const next = [...prev];
        const tmp = next[i]!;
        next[i] = next[j]!;
        next[j] = tmp;
        return next;
      }),
    [setBlocks],
  );
  const append = useCallback(
    (b: Block | Block[]) =>
      setBlocks((prev) => [...prev, ...(Array.isArray(b) ? b : [b])]),
    [setBlocks],
  );

  if (layout.error) {
    return (
      <StatePanel
        kind={layout.error.data?.code === "FORBIDDEN" ? "denied" : "error"}
        title={t(
          layout.error.data?.code === "FORBIDDEN"
            ? "uiPatterns.editorDenied"
            : "uiPatterns.loadFailed",
        )}
        action={
          <Button onClick={() => void layout.refetch()}>
            {t("uiPatterns.retry")}
          </Button>
        }
      >
        {layout.error.message}
      </StatePanel>
    );
  }
  if (layout.isLoading || blocks === undefined) {
    return <p className="muted text-sm">{t("admin.landing.loading")}</p>;
  }

  const fetchFreshLayout = () =>
    refreshFresh({
      fetch:
        typeof utils.home.layout.fetch === "function"
          ? () => utils.home.layout.fetch({ owner }, { staleTime: 0 })
          : undefined,
      refetch:
        typeof layout.refetch === "function"
          ? () => layout.refetch({ throwOnError: true })
          : undefined,
      invalidate: () => utils.home.layout.invalidate({ owner }),
    });

  const refreshLayoutAfterSave = async (submitted: Block[]) => {
    if (!activeRef.current || refreshLock.current || reloadLock.current) return;
    refreshLock.current = true;
    pendingSubmittedRef.current = submitted;
    setRefreshing(true);
    setRefreshError(null);
    try {
      const fresh = await fetchFreshLayout();
      if (!activeRef.current) return;
      setNeedsRefresh(false);
      pendingSubmittedRef.current = null;
      if (fresh) {
        setDraft((current) => {
          if (!current) return null;
          if (jsonValuesEqual(current.blocks, submitted)) {
            return null;
          }
          // Only adopt the refreshed timestamp onto an intervening edit if the server
          // matches what we just saved; otherwise preserve the older token so Save flags CONFLICT.
          return jsonValuesEqual(fresh.blocks, submitted)
            ? {
                blocks: current.blocks,
                baseline: submitted,
                expectedUpdatedAt: fresh.updatedAt,
              }
            : current;
        });
      } else {
        setDraft((current) =>
          current && jsonValuesEqual(current.blocks, submitted)
            ? null
            : current,
        );
      }
    } catch (error) {
      if (!activeRef.current) return;
      setNeedsRefresh(true);
      setRefreshError(
        error instanceof Error ? error.message : t("uiPatterns.loadFailed"),
      );
    } finally {
      refreshLock.current = false;
      saveLock.current = false;
      if (activeRef.current) setRefreshing(false);
    }
  };

  const reloadLayout = async () => {
    if (
      reloading ||
      save.isPending ||
      saveLock.current ||
      refreshing ||
      refreshLock.current ||
      reloadLock.current
    )
      return;
    reloadLock.current = true;
    setReloading(true);
    setReloadError(null);
    try {
      await fetchFreshLayout();
      if (!activeRef.current) return;
      setDraft(null);
      setNeedsRefresh(false);
      setRefreshError(null);
      pendingSubmittedRef.current = null;
      save.reset?.();
    } catch (error) {
      if (!activeRef.current) return;
      setReloadError(
        error instanceof Error ? error.message : t("uiPatterns.loadFailed"),
      );
    } finally {
      reloadLock.current = false;
      if (activeRef.current) setReloading(false);
    }
  };

  const saveDisabled =
    !dirty || save.isPending || refreshing || needsRefresh || reloading;

  // Both save locations share a same-tick guard and the exact submitted snapshot + CAS token.
  const saveLayout = () => {
    if (
      readOnly ||
      saveDisabled ||
      !draft ||
      saveLock.current ||
      refreshLock.current ||
      reloadLock.current
    )
      return;
    saveLock.current = true;
    setReloadError(null);
    const submitted = draft.blocks;
    const submittedExpectedUpdatedAt = draft.expectedUpdatedAt;
    let succeeded = false;
    save.mutate(
      {
        owner,
        blocks: submitted,
        expectedUpdatedAt: submittedExpectedUpdatedAt,
      },
      {
        onSuccess: () => {
          succeeded = true;
          if (!activeRef.current) return;
          setDraft((current) =>
            current ? { ...current, baseline: submitted } : current,
          );
          void refreshLayoutAfterSave(submitted);
        },
        onSettled: () => {
          if (!succeeded) {
            saveLock.current = false;
          }
        },
      },
    );
  };
  const present = new Set(blocks.map((b) => b.type));
  const missingSystem = SYSTEM_BLOCK_TYPES.filter((tp) => !present.has(tp));

  const addByValue = (value: string) => {
    if (value.startsWith("system:")) {
      append({
        id: newBlockId(),
        type: value.slice(7) as Block["type"],
      } as Block);
    } else if (value.startsWith("content:")) {
      append(
        makeContentBlock(
          value.slice(8) as (typeof CONTENT_BLOCK_TYPES)[number],
        ),
      );
    } else if (value.startsWith("columns:")) {
      append(makeColumnsBlock(Number(value.slice(8))));
    } else if (value.startsWith("preset:")) {
      append(makePreset(value.slice(7)));
    }
  };

  if (denied) return <p role="alert">{t("uiPatterns.loadFailed")}</p>;
  return (
    <div className="space-y-4">
      <p className="muted text-sm">{t("saveBoundary.layout")}</p>
      {/* Save bar (no heading — the tab description / page card provides context). */}
      <div className="flex flex-wrap items-center justify-end gap-3">
        <div className="flex flex-wrap items-center gap-3">
          <label className="flex items-center gap-2 text-sm">
            <span className="muted">{t("common.language")}</span>
            <select
              value={locale}
              onChange={(e) => setLocale(e.target.value)}
              className="select field-auto min-w-28"
            >
              {(languages.data ?? []).map((l) => (
                <option key={l.code} value={l.code}>
                  {l.label}
                </option>
              ))}
            </select>
          </label>
          {!readOnly && (
            <>
              {dirty && (
                <span className="muted text-xs">
                  {t("admin.landing.layout.unsaved")}
                </span>
              )}
              <button
                type="button"
                className="btn-primary btn-sm"
                disabled={saveDisabled}
                onClick={saveLayout}
              >
                {t("admin.landing.layout.save")}
              </button>
            </>
          )}
        </div>
      </div>
      {!readOnly && (
        <MutationFeedback
          error={save.error}
          onReload={() => void reloadLayout()}
          reloadLabel={t("academics.reload")}
          reloading={reloading}
          reloadError={reloadError}
          refreshError={needsRefresh ? refreshError : null}
          refreshing={refreshing}
          onRetryRefresh={() =>
            void refreshLayoutAfterSave(pendingSubmittedRef.current ?? blocks)
          }
          busy={save.isPending}
        />
      )}

      <div className="space-y-3">
        {blocks.map((block, i) => (
          <BlockCard
            key={block.id}
            block={block}
            index={i}
            count={blocks.length}
            locale={locale}
            images={images}
            readOnly={readOnly}
            onChange={updateAt}
            onMove={moveAt}
            onRemove={removeAt}
          />
        ))}
        {blocks.length === 0 && (
          <p className="muted text-sm">{t("admin.landing.layout.empty")}</p>
        )}
      </div>

      {!readOnly && (
        <div className="space-y-1">
          <label htmlFor={addBlockId} className="label">
            {t("admin.landing.layout.addBlockLabel")}
          </label>
          <select
            id={addBlockId}
            value=""
            onChange={(e) => addByValue(e.target.value)}
            className="select field-auto min-w-48"
          >
          <option value="">{t("admin.landing.layout.addBlock")}</option>
          <optgroup label={t("admin.landing.layout.groupContent")}>
            {CONTENT_BLOCK_TYPES.map((tp) => (
              <option key={tp} value={`content:${tp}`}>
                {t(`admin.landing.layout.blockTypes.${tp}`)}
              </option>
            ))}
            <option value="columns:2">
              {t("admin.landing.layout.blockTypes.COLUMNS")}
            </option>
          </optgroup>
          <optgroup label={t("admin.landing.layout.groupPresets")}>
            <option value="preset:cta">
              {t("admin.landing.layout.presets.cta")}
            </option>
            <option value="preset:cards3">
              {t("admin.landing.layout.presets.cards3")}
            </option>
          </optgroup>
          {!contentOnly && missingSystem.length > 0 && (
            <optgroup label={t("admin.landing.layout.groupSystem")}>
              {missingSystem.map((tp) => (
                <option key={tp} value={`system:${tp}`}>
                  {t(`admin.landing.layout.blockTypes.${tp}`)}
                </option>
              ))}
            </optgroup>
          )}
          </select>
        </div>
      )}
      {!readOnly && (
        <FormActions>
          <Button disabled={saveDisabled} onClick={saveLayout}>
            {t("admin.landing.layout.save")}
          </Button>
        </FormActions>
      )}
    </div>
  );
}

const BlockCard = memo(function BlockCard({
  block,
  index,
  count,
  locale,
  images,
  readOnly,
  onChange,
  onMove,
  onRemove,
}: {
  block: Block;
  index: number;
  count: number;
  locale: string;
  images: ImageInfo[];
  readOnly: boolean;
  onChange: (index: number, b: Block) => void;
  onMove: (index: number, dir: "up" | "down") => void;
  onRemove: (index: number) => void;
}) {
  const t = useTranslations();
  const system = isSystemBlock(block.type);
  const handleChange = useCallback(
    (next: Block) => onChange(index, next),
    [onChange, index],
  );

  return (
    <section className="card p-4">
      <div className="flex flex-wrap items-center justify-between gap-2">
        <div className="flex flex-wrap items-center gap-2">
          <span className="badge-slate">
            {t(`admin.landing.layout.blockTypes.${block.type}`)}
          </span>
          {system && (
            <span className="muted text-xs">
              {t("admin.landing.layout.systemHint", {
                tab: t(`admin.landing.tabs.${SYSTEM_BLOCK_TAB[block.type]}`),
              })}
            </span>
          )}
        </div>
        {!readOnly && (
          <div className="flex items-center gap-1.5">
            <button
              type="button"
              className="btn-secondary btn-sm"
              aria-label={`${t("admin.landing.sections.actions.moveUp")} (${t(`admin.landing.layout.blockTypes.${block.type}`)})`}
              disabled={index === 0}
              onClick={() => onMove(index, "up")}
            >
              ↑
            </button>
            <button
              type="button"
              className="btn-secondary btn-sm"
              aria-label={`${t("admin.landing.sections.actions.moveDown")} (${t(`admin.landing.layout.blockTypes.${block.type}`)})`}
              disabled={index === count - 1}
              onClick={() => onMove(index, "down")}
            >
              ↓
            </button>
            <button
              type="button"
              className="link-danger text-xs"
              onClick={() => onRemove(index)}
            >
              {t("admin.landing.layout.remove")}
            </button>
          </div>
        )}
      </div>

      {!system && !readOnly && (
        <div className="mt-3">
          {block.type === "RICH_TEXT" && (
            <RichTextBlockEditor
              block={block}
              locale={locale}
              onChange={handleChange}
            />
          )}
          {block.type === "IMAGE" && (
            <ImageBlockEditor
              block={block}
              locale={locale}
              images={images}
              onChange={handleChange}
            />
          )}
          {block.type === "BUTTONS" && (
            <ButtonsBlockEditor
              block={block}
              locale={locale}
              onChange={handleChange}
            />
          )}
          {block.type === "COLUMNS" && (
            <ColumnsBlockEditor
              block={block}
              locale={locale}
              images={images}
              onChange={handleChange}
            />
          )}
        </div>
      )}
    </section>
  );
});

/** Editor for one leaf block inside a column (reuses the same field editors as the top level). */
function LeafEditor({
  block,
  locale,
  images,
  onChange,
}: {
  block: LeafBlock;
  locale: string;
  images: ImageInfo[];
  onChange: (b: LeafBlock) => void;
}) {
  if (block.type === "RICH_TEXT")
    return (
      <RichTextBlockEditor
        block={block}
        locale={locale}
        onChange={(b) => onChange(b as LeafBlock)}
      />
    );
  if (block.type === "IMAGE")
    return (
      <ImageBlockEditor
        block={block}
        locale={locale}
        images={images}
        onChange={(b) => onChange(b as LeafBlock)}
      />
    );
  return (
    <ButtonsBlockEditor
      block={block}
      locale={locale}
      onChange={(b) => onChange(b as LeafBlock)}
    />
  );
}

function ColumnsBlockEditor({
  block,
  locale,
  images,
  onChange,
}: {
  block: Extract<Block, { type: "COLUMNS" }>;
  locale: string;
  images: ImageInfo[];
  onChange: (b: Block) => void;
}) {
  const t = useTranslations();
  const setColumn = (ci: number, col: LeafBlock[]) =>
    onChange({
      ...block,
      columns: block.columns.map((c, i) => (i === ci ? col : c)),
    });

  return (
    <div className="space-y-3">
      <label className="flex min-h-11 items-center gap-1.5 text-xs text-slate-600 lg:min-h-8">
        <input
          type="checkbox"
          checked={block.card ?? false}
          onChange={(e) => onChange({ ...block, card: e.target.checked })}
        />
        {t("admin.landing.layout.columns.card")}
      </label>

      {block.columns.map((col, ci) => (
        <div key={ci} className="rounded-md border border-slate-200 p-3">
          <div className="mb-2 flex items-center justify-between">
            <span className="text-xs font-semibold text-slate-500 uppercase">
              {t("admin.landing.layout.columns.columnLabel", { n: ci + 1 })}
            </span>
            {block.columns.length > 1 && (
              <button
                type="button"
                className="link-danger text-xs"
                onClick={() =>
                  onChange({
                    ...block,
                    columns: block.columns.filter((_, i) => i !== ci),
                  })
                }
              >
                {t("admin.landing.layout.columns.removeColumn")}
              </button>
            )}
          </div>

          <div className="space-y-2">
            {col.map((leaf, li) => (
              <div key={leaf.id} className="rounded bg-slate-50 p-2">
                <div className="mb-1.5 flex items-center justify-between">
                  <span className="badge-slate">
                    {t(`admin.landing.layout.blockTypes.${leaf.type}`)}
                  </span>
                  <div className="flex items-center gap-1.5">
                    <button
                      type="button"
                      className="btn-secondary btn-sm"
                      aria-label={`${t("admin.landing.sections.actions.moveUp")} (${t(`admin.landing.layout.blockTypes.${leaf.type}`)})`}
                      disabled={li === 0}
                      onClick={() => {
                        const next = [...col];
                        const tmp = next[li]!;
                        next[li] = next[li - 1]!;
                        next[li - 1] = tmp;
                        setColumn(ci, next);
                      }}
                    >
                      ↑
                    </button>
                    <button
                      type="button"
                      className="btn-secondary btn-sm"
                      aria-label={`${t("admin.landing.sections.actions.moveDown")} (${t(`admin.landing.layout.blockTypes.${leaf.type}`)})`}
                      disabled={li === col.length - 1}
                      onClick={() => {
                        const next = [...col];
                        const tmp = next[li]!;
                        next[li] = next[li + 1]!;
                        next[li + 1] = tmp;
                        setColumn(ci, next);
                      }}
                    >
                      ↓
                    </button>
                    <button
                      type="button"
                      className="link-danger text-xs"
                      onClick={() =>
                        setColumn(
                          ci,
                          col.filter((_, i) => i !== li),
                        )
                      }
                    >
                      {t("admin.landing.layout.remove")}
                    </button>
                  </div>
                </div>
                <LeafEditor
                  block={leaf}
                  locale={locale}
                  images={images}
                  onChange={(b) =>
                    setColumn(
                      ci,
                      col.map((x, i) => (i === li ? b : x)),
                    )
                  }
                />
              </div>
            ))}
            <label className="flex flex-col gap-1 text-xs">
              <span className="muted">
                {t("admin.landing.layout.columns.addBlockLabel")}
              </span>
              <select
                value=""
                onChange={(e) => {
                  if (!e.target.value) return;
                  setColumn(ci, [
                    ...col,
                    makeContentBlock(
                      e.target.value as (typeof CONTENT_BLOCK_TYPES)[number],
                    ),
                  ]);
                }}
                className="select field-auto min-w-40 text-base lg:text-xs"
              >
                <option value="">
                  {t("admin.landing.layout.columns.addBlock")}
                </option>
                {CONTENT_BLOCK_TYPES.map((tp) => (
                  <option key={tp} value={tp}>
                    {t(`admin.landing.layout.blockTypes.${tp}`)}
                  </option>
                ))}
              </select>
            </label>
          </div>
        </div>
      ))}

      {block.columns.length < 4 && (
        <button
          type="button"
          className="btn-secondary btn-sm"
          onClick={() =>
            onChange({ ...block, columns: [...block.columns, []] })
          }
        >
          {t("admin.landing.layout.columns.addColumn")}
        </button>
      )}
    </div>
  );
}

function AlignSelect({
  value,
  onChange,
}: {
  value: "left" | "center";
  onChange: (a: "left" | "center") => void;
}) {
  const t = useTranslations();
  return (
    <label className="flex items-center gap-2 text-xs">
      <span className="muted">{t("admin.landing.layout.align.label")}</span>
      <select
        className="select field-auto"
        value={value}
        onChange={(e) => onChange(e.target.value as "left" | "center")}
      >
        <option value="left">{t("admin.landing.layout.align.left")}</option>
        <option value="center">{t("admin.landing.layout.align.center")}</option>
      </select>
    </label>
  );
}

function RichTextBlockEditor({
  block,
  locale,
  onChange,
}: {
  block: Extract<Block, { type: "RICH_TEXT" }>;
  locale: string;
  onChange: (b: Block) => void;
}) {
  const t = useTranslations();
  const fieldId = useId();
  return (
    <div className="space-y-2">
      <label className="label" htmlFor={fieldId}>
        {t("admin.landing.translation.bodyLabel")}
      </label>
      <textarea
        id={fieldId}
        className="textarea w-full font-mono text-base lg:text-xs"
        rows={4}
        value={block.text[locale] ?? ""}
        onChange={(e) =>
          onChange({
            ...block,
            text: { ...block.text, [locale]: e.target.value },
          })
        }
        placeholder={t("admin.landing.layout.richText.placeholder")}
      />
      <AlignSelect
        value={block.align ?? "left"}
        onChange={(a) => onChange({ ...block, align: a })}
      />
    </div>
  );
}

function ImageBlockEditor({
  block,
  locale,
  images,
  onChange,
}: {
  block: Extract<Block, { type: "IMAGE" }>;
  locale: string;
  images: ImageInfo[];
  onChange: (b: Block) => void;
}) {
  const t = useTranslations();
  const captionId = useId();
  return (
    <div className="space-y-2">
      <div className="flex flex-wrap items-center gap-3">
        {block.imageId ? (
          // eslint-disable-next-line @next/next/no-img-element
          <img
            src={`/api/images/${block.imageId}`}
            alt=""
            className="h-16 w-24 rounded border border-slate-200 object-cover"
          />
        ) : (
          <div className="flex h-16 w-24 items-center justify-center rounded border border-dashed border-slate-300 text-xs text-slate-600">
            {t("admin.landing.content.heroImage.none")}
          </div>
        )}
        <label className="flex items-center gap-2 text-xs">
          <span className="muted">
            {t("admin.landing.layout.blockTypes.IMAGE")}
          </span>
          <select
            className="select field-auto min-w-40"
            value={block.imageId}
            onChange={(e) => onChange({ ...block, imageId: e.target.value })}
          >
            <option value="">
              {t("admin.landing.content.heroImage.choose")}
            </option>
            {images.map((img) => (
              <option key={img.id} value={img.id}>
                {img.alt ?? img.id.slice(0, 8)}
              </option>
            ))}
          </select>
        </label>
        <label className="flex items-center gap-2 text-xs">
          <span className="muted">{t("admin.landing.layout.image.width")}</span>
          <select
            className="select field-auto"
            value={block.width ?? "wide"}
            onChange={(e) =>
              onChange({
                ...block,
                width: e.target.value as "narrow" | "wide" | "full",
              })
            }
          >
            <option value="narrow">
              {t("admin.landing.layout.image.narrow")}
            </option>
            <option value="wide">{t("admin.landing.layout.image.wide")}</option>
            <option value="full">{t("admin.landing.layout.image.full")}</option>
          </select>
        </label>
      </div>
      <div className="space-y-1">
        <label htmlFor={captionId} className="label text-xs">
          {t("admin.landing.layout.image.caption")}
        </label>
        <input
          id={captionId}
          className="input w-full"
          value={block.caption?.[locale] ?? ""}
          onChange={(e) =>
            onChange({
              ...block,
              caption: { ...(block.caption ?? {}), [locale]: e.target.value },
            })
          }
        />
      </div>
    </div>
  );
}

function ButtonsBlockEditor({
  block,
  locale,
  onChange,
}: {
  block: Extract<Block, { type: "BUTTONS" }>;
  locale: string;
  onChange: (b: Block) => void;
}) {
  const t = useTranslations();
  const setButton = (i: number, b: (typeof block.buttons)[number]) =>
    onChange({
      ...block,
      buttons: block.buttons.map((x, idx) => (idx === i ? b : x)),
    });
  return (
    <div className="space-y-2">
      {block.buttons.map((b, i) => (
        <div key={i} className="flex flex-wrap items-end gap-2">
          <label className="flex flex-col gap-1 text-xs">
            <span className="muted">
              {t("admin.landing.layout.buttons.label")}
            </span>
            <input
              className="input field-auto min-w-32"
              value={b.label[locale] ?? ""}
              onChange={(e) =>
                setButton(i, {
                  ...b,
                  label: { ...b.label, [locale]: e.target.value },
                })
              }
            />
          </label>
          <label className="flex flex-col gap-1 text-xs">
            <span className="muted">
              {t("admin.landing.layout.buttons.href")}
            </span>
            <input
              className="input field-auto min-w-40"
              value={b.href}
              onChange={(e) => setButton(i, { ...b, href: e.target.value })}
            />
          </label>
          <label className="flex flex-col gap-1 text-xs">
            <span className="muted">
              {t("admin.landing.layout.buttons.style")}
            </span>
            <select
              className="select field-auto"
              value={b.style}
              onChange={(e) =>
                setButton(i, {
                  ...b,
                  style: e.target.value as "primary" | "secondary",
                })
              }
            >
              <option value="primary">
                {t("admin.landing.layout.buttons.primary")}
              </option>
              <option value="secondary">
                {t("admin.landing.layout.buttons.secondary")}
              </option>
            </select>
          </label>
          <button
            type="button"
            className="link-danger min-h-11 text-xs lg:min-h-10"
            onClick={() =>
              onChange({
                ...block,
                buttons: block.buttons.filter((_, idx) => idx !== i),
              })
            }
          >
            {t("admin.landing.layout.remove")}
          </button>
        </div>
      ))}
      <div className="flex items-center gap-3">
        <button
          type="button"
          className="btn-secondary btn-sm"
          onClick={() =>
            onChange({
              ...block,
              buttons: [
                ...block.buttons,
                { label: {}, href: "", style: "primary" },
              ],
            })
          }
        >
          {t("admin.landing.layout.buttons.add")}
        </button>
        <AlignSelect
          value={block.align ?? "left"}
          onChange={(a) => onChange({ ...block, align: a })}
        />
      </div>
    </div>
  );
}

// ---------------------------------------------------------------------------
// Tab — custom pages (standalone /p/<slug> pages)
// ---------------------------------------------------------------------------

type PageRow = {
  id: string;
  slug: string;
  title: Record<string, string>;
  published: boolean;
  showInNav: boolean;
  navOrder: number;
  createdByName: string | null;
  updatedAt: Date;
};

function PagesManager({
  images,
  readOnly,
}: {
  images: ImageInfo[];
  readOnly: boolean;
}) {
  const t = useTranslations();
  const uiLocale = useSafeLocale();
  const aboutToggleId = useId();
  const aboutHelpId = useId();
  const newPageTitleId = useId();
  const pages = api.home.pages.useQuery();
  const aboutMode = api.home.aboutMode.useQuery();
  const denied = useSessionAccessDenied(
    {
      ...pages,
      denialKey: "landing-pages",
      queryKey: trpcQueryKey(api.home.pages, ["home", "pages"]),
    },
    {
      ...aboutMode,
      denialKey: "landing-about-mode",
      queryKey: trpcQueryKey(api.home.aboutMode, ["home", "aboutMode"]),
    },
  );
  useLandingScene("pages", { ready: !!pages.data, denied, scope: "" });
  const utils = api.useUtils();
  const activeRef = useRef(true);
  useEffect(() => {
    activeRef.current = true;
    return () => {
      activeRef.current = false;
    };
  }, []);
  const refreshPagesOnly = () =>
    refreshFresh({
      fetch:
        typeof utils.home.pages.fetch === "function"
          ? () => utils.home.pages.fetch(undefined, { staleTime: 0 })
          : undefined,
      refetch:
        typeof pages.refetch === "function"
          ? () => pages.refetch({ throwOnError: true })
          : undefined,
      invalidate: () => invalidateAndReport(utils.home.pages),
    });
  const refreshAboutOnly = () =>
    refreshFresh({
      fetch:
        typeof utils.home.aboutMode.fetch === "function"
          ? () => utils.home.aboutMode.fetch(undefined, { staleTime: 0 })
          : undefined,
      refetch:
        typeof aboutMode.refetch === "function"
          ? () => aboutMode.refetch({ throwOnError: true })
          : undefined,
      invalidate: () => invalidateAndReport(utils.home.aboutMode),
    });
  const refresh = () =>
    settleRefreshes([
      async () => {
        await refreshPagesOnly();
      },
      async () => {
        await refreshAboutOnly();
      },
    ]);

  const [title, setTitle] = useState("");
  const [createRefreshFailed, setCreateRefreshFailed] = useState(false);
  const [createRefreshing, setCreateRefreshing] = useState(false);
  const validationText = useTranslations("formValidation");
  const {
    formRef: createSectionRef,
    attempted: createAttempted,
    markAttempted: markCreateAttempted,
    resetValidation: resetCreateValidation,
  } = useFormValidation<HTMLElement>();
  const recoverPageCreateRefresh = async () => {
    setCreateRefreshing(true);
    try {
      await refresh();
      setCreateRefreshFailed(false);
    } catch {
      setCreateRefreshFailed(true);
    } finally {
      setCreateRefreshing(false);
    }
  };
  const create = api.home.createPage.useMutation({
    onSuccess: () => {
      setTitle("");
      resetCreateValidation();
      void recoverPageCreateRefresh();
    },
  });
  const aboutLock = useRef(false);
  const aboutSyncLock = useRef(false);
  const aboutReloadLock = useRef(false);
  const aboutRetryLock = useRef(false);
  const [aboutSyncing, setAboutSyncing] = useState(false);
  const [aboutRefreshError, setAboutRefreshError] = useState<string | null>(
    null,
  );
  const [aboutReloading, setAboutReloading] = useState(false);
  const [aboutReloadError, setAboutReloadError] = useState<string | null>(null);
  const [aboutRetrying, setAboutRetrying] = useState(false);
  const syncAbout = async () => {
    if (
      !activeRef.current ||
      aboutSyncLock.current ||
      aboutReloadLock.current
    )
      return;
    aboutSyncLock.current = true;
    setAboutSyncing(true);
    setAboutRefreshError(null);
    try {
      await refresh();
    } catch (error) {
      if (!activeRef.current) return;
      setAboutRefreshError(
        error instanceof Error ? error.message : t("uiPatterns.loadFailed"),
      );
    } finally {
      aboutSyncLock.current = false;
      if (activeRef.current) setAboutSyncing(false);
    }
  };
  const setAboutMode = api.home.setAboutMode.useMutation({
    onSuccess: async () => {
      await syncAbout();
    },
    onSettled: () => {
      aboutLock.current = false;
    },
  });
  const reloadAbout = async () => {
    if (
      aboutReloading ||
      setAboutMode.isPending ||
      aboutLock.current ||
      aboutSyncLock.current ||
      aboutReloadLock.current
    )
      return;
    aboutReloadLock.current = true;
    setAboutReloading(true);
    setAboutReloadError(null);
    try {
      await refresh();
      if (!activeRef.current) return;
      setAboutMode.reset?.();
      setAboutRefreshError(null);
    } catch (error) {
      if (!activeRef.current) return;
      setAboutReloadError(
        error instanceof Error ? error.message : t("uiPatterns.loadFailed"),
      );
    } finally {
      aboutReloadLock.current = false;
      if (activeRef.current) setAboutReloading(false);
    }
  };
  const retryAboutLoad = async () => {
    if (aboutRetrying || aboutRetryLock.current) return;
    aboutRetryLock.current = true;
    setAboutRetrying(true);
    try {
      await refreshAboutOnly();
    } catch {
      // Query error state remains visible on retry failure.
    } finally {
      aboutRetryLock.current = false;
      if (activeRef.current) setAboutRetrying(false);
    }
  };

  const reorderLock = useRef(false);
  const reorderSyncLock = useRef(false);
  const reorderReloadLock = useRef(false);
  const [reorderSyncing, setReorderSyncing] = useState(false);
  const [reorderRefreshError, setReorderRefreshError] = useState<string | null>(
    null,
  );
  const [reorderReloading, setReorderReloading] = useState(false);
  const [reorderReloadError, setReorderReloadError] = useState<string | null>(
    null,
  );
  const syncPages = async () => {
    if (
      !activeRef.current ||
      reorderSyncLock.current ||
      reorderReloadLock.current
    )
      return;
    reorderSyncLock.current = true;
    setReorderSyncing(true);
    setReorderRefreshError(null);
    try {
      await refresh();
    } catch (error) {
      if (!activeRef.current) return;
      setReorderRefreshError(
        error instanceof Error ? error.message : t("uiPatterns.loadFailed"),
      );
    } finally {
      reorderSyncLock.current = false;
      if (activeRef.current) setReorderSyncing(false);
    }
  };
  const reorder = api.home.reorderPages.useMutation({
    onSuccess: async () => {
      await syncPages();
    },
    onSettled: () => {
      reorderLock.current = false;
    },
  });
  const reloadPagesOrder = async () => {
    if (
      reorderReloading ||
      reorder.isPending ||
      reorderLock.current ||
      reorderSyncLock.current ||
      reorderReloadLock.current
    )
      return;
    reorderReloadLock.current = true;
    setReorderReloading(true);
    setReorderReloadError(null);
    try {
      await refresh();
      if (!activeRef.current) return;
      reorder.reset?.();
      setReorderRefreshError(null);
    } catch (error) {
      if (!activeRef.current) return;
      setReorderReloadError(
        error instanceof Error ? error.message : t("uiPatterns.loadFailed"),
      );
    } finally {
      reorderReloadLock.current = false;
      if (activeRef.current) setReorderReloading(false);
    }
  };

  const list = pages.data ?? [];
  const aboutReady =
    aboutMode.data !== undefined && !aboutMode.error && !aboutMode.isLoading;
  const useCustomAbout = aboutMode.data?.useCustom ?? false;
  const customAboutPage = aboutMode.data?.customPage ?? null;
  const customAboutActive = useCustomAbout && !!customAboutPage?.published;
  const customAboutHidden =
    useCustomAbout && !!customAboutPage && !customAboutPage.published;
  const aboutConflict = isStaleConflictError(setAboutMode.error);
  const aboutDisabled =
    !aboutReady ||
    setAboutMode.isPending ||
    aboutSyncing ||
    !!aboutRefreshError ||
    aboutReloading ||
    aboutConflict;
  const reorderBusy =
    reorder.isPending ||
    reorderSyncing ||
    !!reorderRefreshError ||
    reorderReloading ||
    isStaleConflictError(reorder.error);
  const move = (id: string, dir: "up" | "down") => {
    if (
      readOnly ||
      reorderBusy ||
      reorderLock.current ||
      reorderSyncLock.current ||
      reorderReloadLock.current
    )
      return;
    const expectedIds = list.map((p) => p.id);
    const ids = [...expectedIds];
    const i = ids.indexOf(id);
    const j = dir === "up" ? i - 1 : i + 1;
    if (i < 0 || j < 0 || j >= ids.length) return;
    const swap = ids[i]!;
    ids[i] = ids[j]!;
    ids[j] = swap;
    reorderLock.current = true;
    setReorderReloadError(null);
    reorder.mutate({ ids, expectedIds });
  };

  if (denied) return <p role="alert">{t("uiPatterns.loadFailed")}</p>;
  return (
    <div className="space-y-5">
      <section className="card space-y-3 p-5">
        <div className="flex flex-wrap items-start justify-between gap-3">
          <div className="space-y-1">
            <div className="flex flex-wrap items-center gap-2">
              <h2 className="section-title">
                {t("admin.landing.pages.about.title")}
              </h2>
              <span className="muted text-xs">/about</span>
              <span
                className={
                  customAboutActive
                    ? "badge-green"
                    : customAboutHidden
                      ? "badge-amber"
                      : "badge-slate"
                }
              >
                {customAboutActive
                  ? t("admin.landing.pages.about.statusCustom")
                  : customAboutHidden
                    ? t("admin.landing.pages.about.statusCustomHidden")
                    : t("admin.landing.pages.about.statusBuiltIn")}
              </span>
            </div>
            <p id={aboutHelpId} className="muted text-sm">
              {t("admin.landing.pages.about.help")}
            </p>
          </div>
          <div className="flex flex-wrap items-center gap-3">
            <a
              href="/about"
              target="_blank"
              rel="noopener noreferrer"
              className="link inline-flex min-h-11 items-center text-xs lg:min-h-8"
            >
              {t("admin.landing.pages.about.viewLive")} ↗
            </a>
            {customAboutPage && !customAboutActive && (
              <a
                href="/about?preview=custom"
                target="_blank"
                rel="noopener noreferrer"
                className="link inline-flex min-h-11 items-center text-xs lg:min-h-8"
              >
                {t("admin.landing.pages.about.previewCustom")} ↗
              </a>
            )}
          </div>
        </div>
        {!readOnly && (
          <div className="border-t border-slate-100 pt-3">
            <label
              htmlFor={aboutToggleId}
              className="inline-flex min-h-11 cursor-pointer items-center gap-2.5 text-sm font-medium text-slate-800 lg:min-h-9"
            >
              <input
                id={aboutToggleId}
                type="checkbox"
                checked={useCustomAbout}
                disabled={aboutDisabled}
                aria-describedby={aboutHelpId}
                onChange={(e) => {
                  if (
                    aboutDisabled ||
                    aboutMode.data === undefined ||
                    aboutLock.current ||
                    aboutSyncLock.current ||
                    aboutReloadLock.current
                  )
                    return;
                  aboutLock.current = true;
                  setAboutReloadError(null);
                  setAboutMode.mutate({
                    useCustom: e.target.checked,
                    expectedUseCustom: aboutMode.data.useCustom,
                  });
                }}
              />
              <span>
                {customAboutPage
                  ? t("admin.landing.pages.about.toggleLabel")
                  : t("admin.landing.pages.about.createAndToggleLabel")}
              </span>
            </label>
          </div>
        )}
        {aboutMode.error && (
          <InlineNotice
            tone="error"
            announcement="alert"
            action={
              <Button
                variant="secondary"
                size="compact"
                disabled={aboutRetrying}
                onClick={() => void retryAboutLoad()}
              >
                {t("uiPatterns.retry")}
              </Button>
            }
          >
            {t("uiPatterns.loadFailed")}
          </InlineNotice>
        )}
        {customAboutHidden && (
          <InlineNotice tone="warning" announcement="status">
            {t("admin.landing.pages.about.hiddenFallbackNote")}
          </InlineNotice>
        )}
        {!readOnly && (
          <MutationFeedback
            error={setAboutMode.error}
            onReload={() => void reloadAbout()}
            reloading={aboutReloading}
            reloadError={aboutReloadError}
            refreshError={aboutRefreshError}
            refreshing={aboutSyncing}
            onRetryRefresh={() => void syncAbout()}
            busy={setAboutMode.isPending}
          />
        )}
      </section>

      {!readOnly && (
        <section ref={createSectionRef} className="card space-y-3 p-5">
          <h2 className="section-title">
            {t("admin.landing.pages.new.title")}
          </h2>
          <div className="space-y-1">
            <label htmlFor={newPageTitleId} className="label">
              {t("admin.landing.pages.new.titleLabel")}
            </label>
            <div className="flex flex-wrap items-start gap-3">
              <div className="min-w-48 flex-1">
                <input
                  id={newPageTitleId}
                  className="input w-full"
                  value={title}
                  aria-invalid={
                    createAttempted && !title.trim() ? true : undefined
                  }
                  aria-describedby={
                    createAttempted && !title.trim()
                      ? "landing-page-title-error"
                      : undefined
                  }
                  onChange={(e) => setTitle(e.target.value)}
                  placeholder={t("admin.landing.pages.new.placeholder")}
                />
                <FieldError id="landing-page-title-error">
                  {createAttempted && !title.trim()
                    ? validationText("titleRequired")
                    : null}
                </FieldError>
              </div>
              <button
                type="button"
                className="btn-primary btn-sm"
                disabled={create.isPending}
                onClick={() => {
                  if (!title.trim()) {
                    markCreateAttempted();
                    return;
                  }
                  resetCreateValidation();
                  create.mutate({ title: title.trim() });
                }}
              >
                {t("admin.landing.pages.new.create")}
              </button>
            </div>
          </div>
          {create.error?.data?.approvalId && (
            <InlineNotice tone="warning" announcement="status">
              {t("approvals.queuedBody")}
            </InlineNotice>
          )}
          {create.error && !create.error.data?.approvalId && (
            <span role="alert" className="text-sm text-red-600">
              {localizeAccountErrorOrFallback(
                create.error.message,
                uiLocale,
                formatClientError(create.error, (key) => t(key)),
              )}
            </span>
          )}
          {createRefreshFailed && (
            <InlineNotice
              tone="warning"
              announcement="status"
              action={
                <Button
                  size="compact"
                  disabled={createRefreshing}
                  onClick={() => void recoverPageCreateRefresh()}
                >
                  {t("profileCompletion.retryRefresh")}
                </Button>
              }
            >
              {t("profileCompletion.refreshFailed")}
            </InlineNotice>
          )}
        </section>
      )}

      {!readOnly && (
        <MutationFeedback
          error={reorder.error}
          onReload={() => void reloadPagesOrder()}
          reloading={reorderReloading}
          reloadError={reorderReloadError}
          refreshError={reorderRefreshError}
          refreshing={reorderSyncing}
          onRetryRefresh={() => void syncPages()}
          busy={reorder.isPending}
        />
      )}
      {pages.isLoading && (
        <p className="muted text-sm">{t("admin.landing.loading")}</p>
      )}
      {!pages.isLoading && pages.error && (
        <StatePanel
          kind="error"
          title={t("uiPatterns.loadFailed")}
          action={
            <Button onClick={() => void pages.refetch()}>
              {t("uiPatterns.retry")}
            </Button>
          }
        />
      )}
      {!pages.isLoading && !pages.error && list.length === 0 && (
        <p className="muted text-sm">{t("admin.landing.pages.empty")}</p>
      )}
      {list.map((p, i) => (
        <PageCard
          key={p.id}
          page={{ ...p, title: (p.title ?? {}) as Record<string, string> }}
          aboutCustomActive={p.slug === ABOUT_PAGE_SLUG && customAboutActive}
          images={images}
          readOnly={readOnly}
          readSlug={async (id) => {
            const data = await refreshPagesOnly();
            const record = data?.find((item) => item.id === id);
            if (
              p.slug === ABOUT_PAGE_SLUG ||
              record?.slug === ABOUT_PAGE_SLUG
            ) {
              await invalidateAndReport(utils.home.aboutMode).catch(
                () => undefined,
              );
            }
            if (!record || typeof record.slug !== "string") {
              throw new Error("The saved page address could not be read.");
            }
            return { slug: record.slug, updatedAt: record.updatedAt };
          }}
          onChanged={refresh}
          onMove={move}
          canUp={i > 0}
          canDown={i < list.length - 1}
          moving={reorderBusy}
        />
      ))}
    </div>
  );
}

function PageCard({
  page,
  aboutCustomActive,
  images,
  readOnly,
  readSlug,
  onChanged,
  onMove,
  canUp,
  canDown,
  moving,
}: {
  page: PageRow;
  aboutCustomActive: boolean;
  images: ImageInfo[];
  readOnly: boolean;
  readSlug: (id: string) => Promise<SlugRecord>;
  onChanged: () => Promise<unknown>;
  onMove: (id: string, dir: "up" | "down") => void;
  canUp: boolean;
  canDown: boolean;
  moving: boolean;
}) {
  const t = useTranslations();
  const contentPanelId = useId();
  const review = useLandingReview();
  const utils = api.useUtils();
  const languages = api.i18n.languages.useQuery();
  const [locale, setLocale] = useState("en");
  const [open, setOpen] = useState(false);
  const [opened, setOpened] = useState(false);
  const activeRef = useRef(true);
  useEffect(() => {
    activeRef.current = true;
    return () => {
      activeRef.current = false;
    };
  }, []);
  const submitLock = useRef(false);
  const syncLock = useRef(false);
  const reloadLock = useRef(false);
  const [syncing, setSyncing] = useState(false);
  const [refreshError, setRefreshError] = useState<string | null>(null);
  const [reloading, setReloading] = useState(false);
  const [reloadError, setReloadError] = useState<string | null>(null);
  const syncPage = async () => {
    if (!activeRef.current || syncLock.current || reloadLock.current) return;
    syncLock.current = true;
    setSyncing(true);
    setRefreshError(null);
    try {
      await onChanged();
    } catch (error) {
      if (!activeRef.current) return;
      setRefreshError(
        error instanceof Error ? error.message : t("uiPatterns.loadFailed"),
      );
    } finally {
      syncLock.current = false;
      if (activeRef.current) setSyncing(false);
    }
  };
  const update = api.home.updatePage.useMutation({
    onSuccess: async () => {
      await syncPage();
    },
    onSettled: () => {
      submitLock.current = false;
    },
  });
  const del = api.home.deletePage.useMutation();
  const owner = useLandingIntent();
  const setTitle = api.home.setPageTitle.useMutation({ retry: false });
  const updateBusy =
    update.isPending ||
    syncing ||
    !!refreshError ||
    reloading ||
    isStaleConflictError(update.error);
  const runUpdate = (patch: { published?: boolean; showInNav?: boolean }) => {
    if (
      readOnly ||
      updateBusy ||
      submitLock.current ||
      syncLock.current ||
      reloadLock.current
    )
      return;
    submitLock.current = true;
    setReloadError(null);
    update.mutate({
      id: page.id,
      ...patch,
      expectedUpdatedAt: page.updatedAt,
    });
  };
  const reloadPage = async () => {
    if (
      reloading ||
      update.isPending ||
      submitLock.current ||
      syncLock.current ||
      reloadLock.current
    )
      return;
    reloadLock.current = true;
    setReloading(true);
    setReloadError(null);
    try {
      await onChanged();
      if (!activeRef.current) return;
      update.reset?.();
      setRefreshError(null);
    } catch (error) {
      if (!activeRef.current) return;
      setReloadError(
        error instanceof Error ? error.message : t("uiPatterns.loadFailed"),
      );
    } finally {
      reloadLock.current = false;
      if (activeRef.current) setReloading(false);
    }
  };

  const heading =
    page.title.en ??
    Object.values(page.title)[0] ??
    t("admin.landing.pages.untitled");

  const isAboutAlternative = page.slug === ABOUT_PAGE_SLUG;
  const viewHref = isAboutAlternative
    ? aboutCustomActive
      ? "/about"
      : "/about?preview=custom"
    : `/p/${page.slug}`;

  return (
    <section className="card space-y-3 p-5">
      <div className="flex flex-wrap items-start justify-between gap-3">
        <div className="flex flex-wrap items-center gap-2">
          <h3 className="text-base font-semibold text-slate-900">{heading}</h3>
          <span className="muted text-xs">
            {isAboutAlternative ? "/about" : `/p/${page.slug}`}
          </span>
          {isAboutAlternative && (
            <span className="badge-slate">
              {t("admin.landing.pages.about.pageBadge")}
            </span>
          )}
          <span className={page.published ? "badge-green" : "badge-slate"}>
            {page.published
              ? t("admin.landing.sections.statusVisible")
              : t("admin.landing.sections.statusHidden")}
          </span>
          {/* Match public navigation; hidden pages retain their saved preference. */}
          {page.published && page.showInNav && !isAboutAlternative && (
            <span className="badge-slate">
              {t("admin.landing.pages.inNav")}
            </span>
          )}
        </div>
        {!readOnly && (
          <div className="flex flex-wrap items-center gap-2">
            <a
              href={viewHref}
              target="_blank"
              rel="noopener noreferrer"
              className="link text-xs"
            >
              {t("admin.landing.sections.viewPage")} ↗
            </a>
            <button
              type="button"
              className="btn-secondary btn-sm"
              aria-label={`${t("admin.landing.sections.actions.moveUp")} (${heading})`}
              disabled={!canUp || moving}
              onClick={() => onMove(page.id, "up")}
            >
              ↑
            </button>
            <button
              type="button"
              className="btn-secondary btn-sm"
              aria-label={`${t("admin.landing.sections.actions.moveDown")} (${heading})`}
              disabled={!canDown || moving}
              onClick={() => onMove(page.id, "down")}
            >
              ↓
            </button>
            <button
              type="button"
              className="btn-secondary btn-sm"
              disabled={updateBusy}
              onClick={() => runUpdate({ published: !page.published })}
            >
              {page.published
                ? t("admin.landing.sections.actions.hide")
                : t("admin.landing.sections.actions.show")}
            </button>
            <button
              type="button"
              className="link-danger text-xs"
              disabled={review.blocked("pages:" + page.id)}
              onClick={() =>
                review.open({
                  key: "pages:" + page.id,
                  title: t("admin.landing.pages.confirmDelete"),
                  description: t("actionReview.pageHelp"),
                  details: <p>{heading}</p>,
                  confirmLabel: t("common.delete"),
                  commit: () => del.mutateAsync({ id: page.id }),
                  refresh: () =>
                    isAboutAlternative
                      ? settleRefreshes([
                          () => invalidateAndReport(utils.home.pages),
                          () => invalidateAndReport(utils.home.aboutMode),
                        ])
                      : invalidateAndReport(utils.home.pages),
                  approvalId: queuedApprovalId,
                })
              }
            >
              {t("common.delete")}
            </button>
          </div>
        )}
      </div>

      {!readOnly && (
        <div className="space-y-2 border-t border-slate-100 pt-3 text-xs">
          <div className="flex flex-wrap items-center gap-3">
            <label className="flex items-center gap-2">
              <span className="muted">{t("common.language")}</span>
              <select
                className="select field-auto"
                value={locale}
                onChange={(e) => setLocale(e.target.value)}
              >
                {(languages.data ?? []).map((l) => (
                  <option key={l.code} value={l.code}>
                    {l.label}
                  </option>
                ))}
              </select>
            </label>
            <PageTitleField
              page={page}
              locale={locale}
              setTitle={setTitle}
              onSaved={() =>
                synchronizeLandingText(
                  owner,
                  utils.home.pages,
                  undefined,
                  resolveTrpcQueryKey(api.home.pages, undefined),
                )
              }
            />
            <PageSlugField key={page.id} page={page} readSlug={readSlug} />
            <label className="flex min-h-11 items-center gap-1.5 lg:min-h-10">
              <input
                type="checkbox"
                checked={page.showInNav}
                disabled={updateBusy}
                onChange={(e) => runUpdate({ showInNav: e.target.checked })}
              />
              {t("admin.landing.pages.showInNav")}
            </label>
          </div>
          <MutationFeedback
            error={update.error}
            onReload={() => void reloadPage()}
            reloading={reloading}
            reloadError={reloadError}
            refreshError={refreshError}
            refreshing={syncing}
            onRetryRefresh={() => void syncPage()}
            busy={update.isPending}
          />
        </div>
      )}

      {!readOnly && (
        <div className="border-t border-slate-100 pt-3">
          <button
            type="button"
            aria-expanded={open}
            aria-controls={open ? contentPanelId : undefined}
            onClick={() => {
              setOpened(true);
              setOpen((v) => !v);
            }}
            className="flex min-h-11 items-center gap-2 text-sm font-medium text-slate-600 lg:min-h-8"
          >
            <DisclosureIcon open={open} />
            {t("admin.landing.pages.editContent")}
          </button>
          {opened && (
            <div id={contentPanelId} hidden={!open} className="mt-3">
              <LayoutEditor
                images={images}
                readOnly={readOnly}
                owner={`page:${page.id}`}
                contentOnly
              />
            </div>
          )}
        </div>
      )}
    </section>
  );
}

function PageTitleField({
  page,
  locale,
  setTitle,
  onSaved,
}: {
  page: PageRow;
  locale: string;
  setTitle: ReturnType<typeof api.home.setPageTitle.useMutation>;
  onSaved: () => Promise<unknown>;
}) {
  const t = useTranslations();
  const guidanceId = useId();
  const [drafts, setDrafts] = useState<Record<string, string>>({});
  const [prevTitles, setPrevTitles] = useState<Record<string, string>>(
    () => page.title,
  );
  const [editRevisions, setEditRevisions] = useState<Record<string, number>>(
    {},
  );
  const [acceptedRevisions, setAcceptedRevisions] = useState<
    Record<string, number>
  >({});
  const owner = useLandingIntent();
  const edits = useRef<Record<string, number>>({});
  const attempted = useRef<Record<string, number>>({});
  const serverVal = page.title[locale] ?? "";
  if ((prevTitles[locale] ?? "") !== serverVal) {
    setPrevTitles((previous) => ({ ...previous, [locale]: serverVal }));
    if (
      locale in drafts &&
      (editRevisions[locale] ?? 0) <= (acceptedRevisions[locale] ?? 0)
    ) {
      setDrafts((previous) => {
        const next = { ...previous };
        delete next[locale];
        return next;
      });
    }
  }
  const val = drafts[locale] ?? serverVal;
  return (
    <div className="space-y-1">
      {/* Save guidance describes the field without becoming part of its concise name. */}
      <label className="flex items-center gap-2">
        <span className="muted">{t("admin.landing.pages.titleLabel")}</span>
        <input
          aria-describedby={guidanceId}
          className="input field-auto min-w-40"
          value={val}
          disabled={owner.blocked}
          onChange={(e) => {
            if (owner.blocked) return;
            const nextRevision = (edits.current[locale] ?? 0) + 1;
            edits.current[locale] = nextRevision;
            setEditRevisions((previous) => ({
              ...previous,
              [locale]: nextRevision,
            }));
            setDrafts((previous) => ({
              ...previous,
              [locale]: e.target.value,
            }));
          }}
          onBlur={() => {
            const revision = edits.current[locale] ?? 0;
            if (
              owner.blocked ||
              val === serverVal ||
              revision <= (attempted.current[locale] ?? 0)
            )
              return;
            // Closing/refocusing recovery never turns the prior blur into a new
            // UUID. A later deliberate edit owns the next independent intent.
            attempted.current[locale] = revision;
            const submittedLocale = locale;
            void owner.submit(
              "home.setPageTitle",
              { id: page.id, locale: submittedLocale, value: val },
              (input) => setTitle.mutateAsync(input),
              {
                onAccepted: async (_receipt, { synchronize }) => {
                  setAcceptedRevisions((previous) => ({
                    ...previous,
                    [submittedLocale]: Math.max(
                      previous[submittedLocale] ?? 0,
                      revision,
                    ),
                  }));
                  if (synchronize) await onSaved();
                },
              },
            );
          }}
        />
      </label>
      <p id={guidanceId} className="muted text-xs">
        {t("saveBoundary.blur")}
      </p>
    </div>
  );
}

function PageSlugField({
  page,
  readSlug,
}: {
  page: PageRow;
  readSlug: (id: string) => Promise<SlugRecord>;
}) {
  const t = useTranslations();
  const locale = useSafeLocale();
  const inputId = useId();
  const guidanceId = useId();
  const recoveryId = useId();
  const reloadBtnRef = useRef<HTMLButtonElement>(null);
  const update = api.home.updatePage.useMutation();
  const slug = useSlugDraft(
    page.slug,
    page.updatedAt,
    (value, expectedUpdatedAt) =>
      update.mutateAsync({ id: page.id, slug: value, expectedUpdatedAt }),
    () => readSlug(page.id),
    () => update.reset?.(),
  );
  const showRecovery = slug.needsRefresh && !slug.busy;
  const isConflict =
    update.error?.data?.code === "CONFLICT" && !update.error.data.approvalId;
  const isNotFound =
    update.error?.data?.code === "NOT_FOUND" && !update.error.data.approvalId;

  return (
    <span className="flex flex-wrap items-center gap-1.5">
      <label htmlFor={inputId} className="muted">
        {t("admin.landing.pageAddress")}
      </label>
      <span className="muted">/p/</span>
      <input
        id={inputId}
        className="input field-auto min-w-28"
        value={slug.value}
        disabled={slug.reloading}
        onChange={(e) => slug.change(e.target.value)}
        aria-describedby={
          showRecovery ? `${guidanceId} ${recoveryId}` : guidanceId
        }
        onBlur={(e) => {
          if (reloadBtnRef.current && e.relatedTarget === reloadBtnRef.current)
            return;
          void slug.commit();
        }}
      />
      <span id={guidanceId} className="sr-only">
        {t("saveBoundary.blur")}
      </span>
      {showRecovery && (
        <span role="alert" className="text-xs">
          <span id={recoveryId}>{t("admin.landing.addressRefreshFailed")}</span>{" "}
          <button
            type="button"
            className="link control-compact"
            onClick={() => void slug.refresh()}
          >
            {t("admin.landing.refreshAddress")}
          </button>
        </span>
      )}
      {update.error?.data?.approvalId && (
        <span role="status" className="text-amber-700">
          {t("approvals.queuedBody")}
        </span>
      )}
      {update.error && !update.error.data?.approvalId && (
        <span
          role={slug.reloadError !== null ? "status" : "alert"}
          className="flex flex-wrap items-center gap-2 text-red-600"
        >
          <span>
            {localizeAccountErrorOrFallback(
              update.error.message,
              locale,
              isNotFound
                ? t("errorRecovery.notFound")
                : isConflict
                  ? t("errorRecovery.conflict")
                  : t("errorRecovery.generic"),
            )}
          </span>
          {(isConflict || isNotFound) && (
            <button
              ref={reloadBtnRef}
              type="button"
              className="btn-secondary control-compact"
              disabled={slug.reloading || slug.busy}
              onMouseDown={(e) => e.preventDefault()}
              onClick={() => void slug.reload()}
            >
              {t("academics.reload")}
            </button>
          )}
        </span>
      )}
      {slug.reloadError !== null && (
        <span role="alert" className="text-red-600">
          {localizeAccountErrorOrFallback(
            slug.reloadError,
            locale,
            t("uiPatterns.loadFailed"),
          )}
        </span>
      )}
    </span>
  );
}

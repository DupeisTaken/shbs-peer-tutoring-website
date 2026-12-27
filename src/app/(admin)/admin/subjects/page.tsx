"use client";

import {
  useContext,
  useEffect,
  useLayoutEffect,
  useRef,
  useState,
} from "react";
import Link from "next/link";
import { QueryClientContext } from "@tanstack/react-query";
import { trpcProcedureKey, trpcQueryKey } from "~/lib/trpc-query-key";
import { useSessionAccessDenied } from "~/app/_components/session-view-state";
import { useLocale, useTranslations } from "next-intl";
import { api, type RouterOutputs } from "~/trpc/react";
import {
  localizeAccountErrorOrFallback,
  localizeClientError,
} from "~/lib/account-error-message";
import {
  formatClientError,
  type ClientErrorLike,
} from "~/lib/client-error-message";
import {
  FieldError,
  useFormValidation,
} from "~/app/_components/ui/form-validation";
import { courseName } from "~/lib/course-catalogue";
import { MAX_IMPORT_BYTES, parseCourseImport } from "~/lib/course-import";
import { CourseCatalogueTable } from "~/app/_components/course-catalogue-table";
import { useReadOnly } from "~/app/_components/read-only";
import { useActionReview } from "~/app/_components/ui/action-review";
import { invalidateAndReport } from "~/lib/invalidate-refresh";
import { invalidateAssignmentMatchingContext } from "~/lib/invalidate-matching-context";
import { settleRefreshes } from "~/lib/settle-refreshes";
import { queuedApprovalId } from "~/lib/approval-outcome";
import { QueryFeedback } from "~/app/_components/ui/query-feedback";
import { InlineNotice, StatePanel } from "~/app/_components/ui/patterns";
import { Button } from "~/app/_components/ui/button";

type Group = RouterOutputs["admin"]["courseGroups"][number];
type Level = RouterOutputs["admin"]["subjectLevels"][number];
type Variant = RouterOutputs["admin"]["subjects"][number];
type Catalogue = { groups: Group[]; levels: Level[]; variants: Variant[] };
type ExpectedLevel = {
  name: string;
  prefix: string;
  rank: number;
  apScored: boolean;
  active: boolean;
};
type UpdateLevelInput = {
  id: string;
  name?: string;
  prefix?: string;
  apScored?: boolean;
  expectedLevel: ExpectedLevel;
};
const toExpectedLevel = (level: Level): ExpectedLevel => ({
  name: level.name,
  prefix: level.prefix,
  rank: level.rank,
  apScored: level.apScored,
  active: level.active,
});
const sameExpectedLevel = (a: ExpectedLevel, b: ExpectedLevel) =>
  a.name === b.name &&
  a.prefix === b.prefix &&
  a.rank === b.rank &&
  a.apScored === b.apScored &&
  a.active === b.active;
function isConflictError(error: unknown): boolean {
  if (!error || typeof error !== "object") return false;
  const data = (error as { data?: { code?: unknown } | null }).data;
  return data?.code === "CONFLICT";
}
const catalogueIntent = (procedure: string, input: unknown) =>
  JSON.stringify([procedure, input]);

/** Each level row pins its pre-edit baseline while dirty or conflict-locked so
 * background refetches never silently overwrite the CAS token on blur or retry. */
function SubjectLevelRow({
  level,
  index,
  totalLevels,
  readOnly,
  writesBlocked,
  reorderPending,
  updatePending,
  savingLevelField,
  levelFieldReadOnly,
  reviewBlocked,
  conflictLocked,
  syncNonce,
  onUpdateLevel,
  onMove,
  onRemove,
}: {
  level: Level;
  index: number;
  totalLevels: number;
  readOnly: boolean;
  writesBlocked: boolean;
  reorderPending: boolean;
  updatePending: boolean;
  savingLevelField: string | null;
  levelFieldReadOnly: (fieldKey: string) => boolean;
  reviewBlocked: boolean;
  conflictLocked: boolean;
  syncNonce: number;
  onUpdateLevel: (
    field: "name" | "prefix" | "apScored",
    input: UpdateLevelInput,
  ) => void;
  onMove: (direction: number) => void;
  onRemove: () => void;
}) {
  const t = useTranslations("courseGroups");
  const liveBaseline = toExpectedLevel(level);
  const [baseline, setBaseline] = useState<ExpectedLevel>(liveBaseline);
  const [nameDraft, setNameDraft] = useState(level.name);
  const [prefixDraft, setPrefixDraft] = useState(level.prefix);
  const [lastSyncNonce, setLastSyncNonce] = useState(syncNonce);
  const savingThisLevel =
    savingLevelField === `${level.id}:name` ||
    savingLevelField === `${level.id}:prefix` ||
    savingLevelField === `${level.id}:apScored`;
  const isDirty = nameDraft !== baseline.name || prefixDraft !== baseline.prefix;
  if (syncNonce !== lastSyncNonce) {
    setLastSyncNonce(syncNonce);
    setBaseline(liveBaseline);
    setNameDraft(level.name);
    setPrefixDraft(level.prefix);
  } else if (
    !isDirty &&
    !conflictLocked &&
    !savingThisLevel &&
    !sameExpectedLevel(liveBaseline, baseline)
  ) {
    setBaseline(liveBaseline);
    setNameDraft(level.name);
    setPrefixDraft(level.prefix);
  }
  const nameReadOnly = levelFieldReadOnly(`${level.id}:name`);
  const prefixReadOnly = levelFieldReadOnly(`${level.id}:prefix`);
  return (
    <li className="flex flex-wrap items-end gap-3 rounded-lg border border-slate-200 p-3">
      <span className="flex min-h-11 items-center font-semibold text-slate-500 lg:min-h-9">
        {index + 1}
      </span>
      <label className="min-w-28 flex-1">
        <span className="label">{t("levelName")}</span>
        <input
          aria-label={t("levelLabel", { name: baseline.name })}
          className="input min-h-11 w-full lg:min-h-9"
          aria-describedby="subject-level-save-help"
          value={nameDraft}
          readOnly={nameReadOnly}
          onChange={(e) => setNameDraft(e.target.value)}
          onBlur={(e) => {
            if (nameReadOnly) return;
            const trimmed = e.target.value.trim();
            if (trimmed && trimmed !== baseline.name) {
              onUpdateLevel("name", {
                id: level.id,
                name: trimmed,
                expectedLevel: baseline,
              });
            }
          }}
        />
      </label>
      <label className="min-w-28 flex-1">
        <span className="label">{t("prefix")}</span>
        <input
          aria-label={t("prefixLabel", { name: baseline.name })}
          className="input min-h-11 w-full lg:min-h-9"
          aria-describedby="subject-level-save-help"
          value={prefixDraft}
          readOnly={prefixReadOnly}
          onChange={(e) => setPrefixDraft(e.target.value)}
          onBlur={(e) => {
            if (prefixReadOnly) return;
            const trimmed = e.target.value.trim();
            if (trimmed !== baseline.prefix) {
              onUpdateLevel("prefix", {
                id: level.id,
                prefix: trimmed,
                expectedLevel: baseline,
              });
            }
          }}
        />
      </label>
      <label className="flex min-h-11 items-center gap-2 text-sm lg:min-h-9">
        <input
          type="checkbox"
          checked={baseline.apScored}
          disabled={writesBlocked || updatePending}
          onChange={(e) => {
            onUpdateLevel("apScored", {
              id: level.id,
              apScored: e.target.checked,
              expectedLevel: baseline,
            });
          }}
        />
        {t("apScore")}
      </label>
      {!readOnly && (
        <div className="flex flex-wrap gap-2">
          <button
            type="button"
            className="btn-secondary min-h-11 lg:min-h-9"
            aria-label={t("moveUp", { name: level.name })}
            disabled={writesBlocked || index === 0 || reorderPending}
            onClick={() => onMove(-1)}
          >
            ↑
          </button>
          <button
            type="button"
            className="btn-secondary min-h-11 lg:min-h-9"
            aria-label={t("moveDown", { name: level.name })}
            disabled={
              writesBlocked || index === totalLevels - 1 || reorderPending
            }
            onClick={() => onMove(1)}
          >
            ↓
          </button>
          <button
            type="button"
            className="btn-danger min-h-11 lg:min-h-9"
            disabled={writesBlocked || reviewBlocked}
            onClick={onRemove}
          >
            {t("remove")}
          </button>
        </div>
      )}
    </li>
  );
}

/** Local drafts keep toggles, per-level names and previews together until a deliberate save. */
function GroupEditor({
  group,
  levels,
  variants,
  done,
  invalidate,
  blocked,
  admit,
  release,
  onQueued,
  isQueued,
}: {
  group?: Group;
  levels: Level[];
  variants: Variant[];
  done: () => void;
  invalidate: (onReady?: () => void) => Promise<unknown>;
  blocked: boolean;
  admit: (procedure: string, input: unknown) => boolean;
  release: () => void;
  onQueued: (error: unknown) => void;
  isQueued: (procedure: string, input: unknown) => boolean;
}) {
  const t = useTranslations("courseGroups");
  const allT = useTranslations();
  const locale = useLocale();
  const validationText = useTranslations("formValidation");
  const saveText = useTranslations("saveBoundary");
  const { formRef, attempted, markAttempted, resetValidation } =
    useFormValidation<HTMLFormElement>();
  const [name, setName] = useState(group?.name ?? "");
  const [accepted, setAccepted] = useState(false);
  const [queued, setQueued] = useState(false);
  const reviewText = useTranslations("actionReview");
  const [offers, setOffers] = useState<
    Record<string, { baseName: string; subjectId?: string }>
  >(() =>
    Object.fromEntries(
      (group?.subjects ?? [])
        .filter((s) => s.active)
        .map((s) => [
          s.levelId ?? "",
          { baseName: s.baseName || s.name, subjectId: s.id },
        ]),
    ),
  );
  const save = api.admin.saveCourseGroup.useMutation({
    onSuccess: async () => {
      // Acceptance is final even when the following catalogue read fails.
      setAccepted(true);
      await invalidate(done);
    },
    onError: (error) => {
      if (!queuedApprovalId(error)) return;
      setAccepted(true);
      setQueued(true);
      onQueued(error);
    },
    onSettled: release,
  });
  const choices = [
    ...levels.map((l) => ({ id: l.id, name: l.name, prefix: l.prefix })),
    ...(offers[""] || group?.subjects.some((s) => !s.levelId)
      ? [{ id: "", name: t("noLevel"), prefix: "" }]
      : []),
  ];
  const offerEntries = Object.entries(offers);
  const nameInvalid = attempted && !name.trim();
  const offersEmptyInvalid = attempted && offerEntries.length === 0;
  const hasEmptyBaseName = offerEntries.some(([, v]) => !v.baseName.trim());
  const input = {
    id: group?.id,
    name,
    offerings: offerEntries.map(([levelId, value]) => ({
      ...value,
      levelId: levelId || null,
    })),
  };
  return (
    <form
      ref={formRef}
      noValidate
      className="space-y-4"
      onSubmit={(event) => {
        event.preventDefault();
        if (accepted || save.isPending) return;
        if (!name.trim() || !offerEntries.length || hasEmptyBaseName) {
          markAttempted();
          return;
        }
        if (!admit("saveCourseGroup", input)) return;
        resetValidation();
        save.mutate(input);
      }}
    >
      <fieldset
        disabled={blocked || accepted || save.isPending}
        className="space-y-4"
      >
        <div>
          <label className="block">
            <span className="label">{t("groupName")}</span>
            <input
              className="input min-h-11 w-full lg:min-h-9"
              required
              maxLength={120}
              aria-invalid={nameInvalid || undefined}
              aria-describedby={nameInvalid ? "group-name-error" : undefined}
              value={name}
              onChange={(e) => setName(e.target.value)}
            />
          </label>
          <FieldError id="group-name-error">
            {nameInvalid ? validationText("enterName") : null}
          </FieldError>
        </div>
        <div>
          <fieldset
            className={`space-y-3 ${offersEmptyInvalid ? "field-group-invalid p-3" : ""}`}
            data-invalid={offersEmptyInvalid ? "true" : undefined}
            aria-describedby={
              offersEmptyInvalid ? "group-offers-error" : undefined
            }
          >
            <legend className="label">{t("offeredLevels")}</legend>
          {choices.map((level) => (
            <div
              key={level.id}
              className="rounded-lg border border-slate-200 p-3"
            >
              <label className="flex min-h-11 items-center gap-3 lg:min-h-8">
                <input
                  type="checkbox"
                  checked={!!offers[level.id]}
                  onChange={(e) =>
                    setOffers((current) => {
                      const next = { ...current };
                      if (e.target.checked) {
                        const existing = group?.subjects.find(
                          (s) => s.levelId === level.id,
                        );
                        next[level.id] = {
                          baseName: (existing?.baseName ?? "") || name,
                          subjectId: existing?.id,
                        };
                      } else delete next[level.id];
                      return next;
                    })
                  }
                />
                <span className="font-medium">{level.name}</span>
              </label>
              {offers[level.id] && (
                <div className="mt-2 grid gap-3 sm:grid-cols-2">
                  <div>
                    <label className="block">
                      <span className="label">
                        {t("baseName", { level: level.name })}
                      </span>
                      <input
                        className="input min-h-11 w-full lg:min-h-9"
                        required
                        maxLength={160}
                        aria-invalid={
                          attempted && !offers[level.id]!.baseName.trim()
                            ? true
                            : undefined
                        }
                        aria-describedby={
                          attempted && !offers[level.id]!.baseName.trim()
                            ? `group-level-${level.id}-error`
                            : undefined
                        }
                        value={offers[level.id]!.baseName}
                        onChange={(e) =>
                          setOffers({
                            ...offers,
                            [level.id]: {
                              ...offers[level.id]!,
                              baseName: e.target.value,
                            },
                          })
                        }
                      />
                    </label>
                    <FieldError id={`group-level-${level.id}-error`}>
                      {attempted && !offers[level.id]!.baseName.trim()
                        ? validationText("enterName")
                        : null}
                    </FieldError>
                  </div>
                  <label>
                    <span className="label">{t("existingVariant")}</span>
                    <select
                      className="select min-h-11 w-full lg:min-h-9"
                      value={offers[level.id]!.subjectId ?? ""}
                      onChange={(e) => {
                        const subject = variants.find(
                          (s) => s.id === e.target.value,
                        );
                        setOffers({
                          ...offers,
                          [level.id]: {
                            baseName:
                              (subject?.baseName ?? "") ||
                              (subject?.name ?? name),
                            subjectId: subject?.id,
                          },
                        });
                      }}
                    >
                      <option value="">{t("newVariant")}</option>
                      {variants
                        .filter((s) => (s.levelId ?? "") === level.id)
                        .map((s) => (
                          <option key={s.id} value={s.id}>
                            {s.name}
                          </option>
                        ))}
                    </select>
                  </label>
                  <p className="text-sm text-slate-600 sm:col-span-2">
                    {t("preview")}:{" "}
                    <strong>
                      {courseName(offers[level.id]!.baseName, level.prefix)}
                    </strong>
                  </p>
                </div>
              )}
            </div>
          ))}
          </fieldset>
          <FieldError id="group-offers-error">
            {offersEmptyInvalid ? validationText("selectOption") : null}
          </FieldError>
        </div>
      </fieldset>
      <p className="muted text-sm">{t("archiveHelp")}</p>
      {save.error && !queuedApprovalId(save.error) && (
        <p role="alert" className="text-sm text-red-600">
          {localizeAccountErrorOrFallback(
            save.error.message,
            locale,
            formatClientError(save.error, (key) => allT(key)),
          )}
        </p>
      )}
      {accepted && (
        <p role="status">
          {queued ? reviewText("queued") : t("savedRefreshing")}
        </p>
      )}
      <p className="muted text-sm">{saveText("form")}</p>
      <div className="flex flex-wrap gap-2">
        <button
          type="submit"
          className="btn-primary min-h-11 lg:min-h-9"
          disabled={
            blocked ||
            accepted ||
            isQueued("saveCourseGroup", input) ||
            save.isPending
          }
        >
          {t("save")}
        </button>
        <button
          className="btn-secondary min-h-11 lg:min-h-9"
          type="button"
          disabled={save.isPending}
          onClick={done}
        >
          {t("cancel")}
        </button>
      </div>
    </form>
  );
}

export default function SubjectsPage() {
  const t = useTranslations("courseGroups");
  const allT = useTranslations();
  const locale = useLocale();
  const validationText = useTranslations("formValidation");
  const {
    formRef: newLevelFormRef,
    attempted: newLevelAttempted,
    markAttempted: markNewLevelAttempted,
    resetValidation: resetNewLevelValidation,
  } = useFormValidation<HTMLFormElement>();
  const saveText = useTranslations("saveBoundary");
  const errorRecovery = useTranslations("errorRecovery");
  const academics = useTranslations("academics");
  const roomOrder = useTranslations("roomOrder");
  const readOnly = useReadOnly();
  const utils = api.useUtils();
  const queryClient = useContext(QueryClientContext);
  const [accessDenied, setAccessDenied] = useState(false);
  const groups = api.admin.courseGroups.useQuery(undefined, {
    enabled: !accessDenied,
  });
  const levels = api.admin.subjectLevels.useQuery(undefined, {
    enabled: !accessDenied,
  });
  const variants = api.admin.subjects.useQuery(undefined, {
    enabled: !accessDenied,
  });
  const denied = useSessionAccessDenied(
    {
      ...groups,
      isSuccess: groups.isSuccess && groups.data != null,
      queryKey: trpcQueryKey(api.admin.courseGroups, ["admin", "courseGroups"]),
    },
    {
      ...levels,
      isSuccess: levels.isSuccess && levels.data != null,
      queryKey: trpcQueryKey(api.admin.subjectLevels, [
        "admin",
        "subjectLevels",
      ]),
    },
    {
      ...variants,
      isSuccess: variants.isSuccess && variants.data != null,
      queryKey: trpcQueryKey(api.admin.subjects, ["admin", "subjects"]),
    },
  );
  if (accessDenied !== denied) setAccessDenied(denied);
  useEffect(() => {
    if (!denied || !queryClient) return;
    queryClient.removeQueries({
      queryKey: trpcProcedureKey(api.admin.courseGroups, [
        "admin",
        "courseGroups",
      ]),
      exact: false,
    });
    queryClient.removeQueries({
      queryKey: trpcProcedureKey(api.admin.subjectLevels, [
        "admin",
        "subjectLevels",
      ]),
      exact: false,
    });
    queryClient.removeQueries({
      queryKey: trpcProcedureKey(api.admin.subjects, ["admin", "subjects"]),
      exact: false,
    });
  }, [denied, queryClient]);
  const viewReady =
    groups.data != null && levels.data != null && variants.data != null;
  const currentCatalogue =
    !denied && viewReady
      ? { groups: groups.data, levels: levels.data, variants: variants.data }
      : null;
  const signature = currentCatalogue ? JSON.stringify(currentCatalogue) : "";
  const [snapshot, setSnapshot] = useState<{
    signature: string;
    catalogue: Catalogue;
  } | null>(null);
  // Retain render state rather than reading a mutable ref. Equal catalogues may
  // arrive as new arrays; their content identity prevents a mirror render loop.
  if (denied && snapshot) setSnapshot(null);
  else if (currentCatalogue && snapshot?.signature !== signature)
    setSnapshot({ signature, catalogue: currentCatalogue });
  const catalogue = denied
    ? null
    : (currentCatalogue ?? snapshot?.catalogue ?? null);
  const [editing, setEditing] = useState<string | null>(null);
  const [newLevel, setNewLevel] = useState("");
  const [importMessage, setImportMessage] = useState("");
  const [importError, setImportError] = useState<string | null>(null);
  const [readingImport, setReadingImport] = useState(false);
  const [writePending, setWritePending] = useState(false);
  const admission = useRef(false);
  const [acceptedSave, setAcceptedSave] = useState(false);
  const [refreshing, setRefreshing] = useState(false);
  const [refreshFailure, setRefreshFailure] = useState<Error | null>(null);
  const [reloadFailedVersion, setReloadFailedVersion] = useState<number | null>(
    null,
  );
  const refreshLease = useRef<Promise<boolean> | null>(null);
  const pendingMatchingRefresh = useRef(false);
  const completions = useRef<(() => void)[]>([]);
  const pendingLevelIdRef = useRef<string | null>(null);
  const [conflictLevelIds, setConflictLevelIds] = useState<
    Record<string, true>
  >({});
  const [levelSyncNonces, setLevelSyncNonces] = useState<
    Record<string, number>
  >({});
  const [reloadVersion, setReloadVersion] = useState(0);
  const review = useActionReview();
  useEffect(() => {
    if (denied) review.revoke?.();
  }, [denied, review]);
  const [queuedIntents, setQueuedIntents] = useState<Record<string, string>>(
    {},
  );
  const admittedIntent = useRef("");
  const isQueued = (procedure: string, input: unknown) =>
    !!queuedIntents[catalogueIntent(procedure, input)];
  const acceptQueued = (error: unknown) => {
    const approvalId = queuedApprovalId(error);
    if (approvalId) {
      const intent = admittedIntent.current;
      setQueuedIntents((current) => ({ ...current, [intent]: approvalId }));
    }
  };
  const readFailure =
    groups.error ?? levels.error ?? variants.error ?? refreshFailure;
  const missingRead = [groups, levels, variants].some(
    (query) => query.isSuccess && query.data == null,
  );
  const anyFetching =
    groups.isFetching || levels.isFetching || variants.isFetching;
  const catalogueDataVersion =
    (groups.dataUpdatedAt ?? 0) +
    (levels.dataUpdatedAt ?? 0) +
    (variants.dataUpdatedAt ?? 0);
  const allCatalogueReadsHealthy =
    !refreshing &&
    !acceptedSave &&
    !anyFetching &&
    groups.isSuccess &&
    levels.isSuccess &&
    variants.isSuccess &&
    !groups.error &&
    !levels.error &&
    !variants.error &&
    !missingRead;
  if (refreshFailure && allCatalogueReadsHealthy) {
    setRefreshFailure(null);
  }
  if (
    reloadFailedVersion !== null &&
    catalogueDataVersion !== reloadFailedVersion &&
    allCatalogueReadsHealthy
  ) {
    setReloadFailedVersion(null);
  }
  const reloadFailed =
    reloadFailedVersion !== null &&
    !(catalogueDataVersion !== reloadFailedVersion && allCatalogueReadsHealthy);
  const catalogueAvailable =
    !readOnly &&
    viewReady &&
    !denied &&
    !readFailure &&
    !missingRead &&
    !acceptedSave &&
    !refreshing &&
    !review.blocked("catalogue");
  const availability = useRef(catalogueAvailable);
  useLayoutEffect(() => {
    availability.current = catalogueAvailable;
  }, [catalogueAvailable]);
  const writesBlocked = !catalogueAvailable || writePending;
  const admit = (procedure: string, input: unknown) => {
    // All writes derive catalogue relationships/ranks from these same three reads.
    // The ref closes same-turn admission before React publishes pending state.
    if (
      !availability.current ||
      admission.current ||
      refreshLease.current ||
      isQueued(procedure, input)
    )
      return false;
    admittedIntent.current = catalogueIntent(procedure, input);
    admission.current = true;
    setWritePending(true);
    return true;
  };
  const release = () => {
    admission.current = false;
    setWritePending(false);
  };
  const refreshCatalogue = (): Promise<boolean> => {
    if (refreshLease.current) return refreshLease.current;
    setRefreshing(true);
    const refresh = async (): Promise<boolean> => {
      try {
        const invalidateMatching = pendingMatchingRefresh.current;
        // Inspect actual refetch results: default invalidation suppresses GET errors.
        // allSettled keeps ownership until every prerequisite read has finished.
        const [results, matchingResult] = await Promise.all([
          Promise.allSettled(
            [
              () => groups.refetch({ throwOnError: true }),
              () => levels.refetch({ throwOnError: true }),
              () => variants.refetch({ throwOnError: true }),
            ].map(async (read) => read()),
          ),
          invalidateMatching
            ? invalidateAssignmentMatchingContext(utils, true).then(
                () => ({ status: "fulfilled" as const }),
                (reason: unknown) => ({ status: "rejected" as const, reason }),
              )
            : Promise.resolve({ status: "fulfilled" as const }),
        ]);
        for (const result of results) {
          if (result.status === "rejected") {
            const cause: unknown = result.reason;
            throw cause instanceof Error
              ? cause
              : new Error(t("loadFailed"), { cause });
          }
          if (result.value.error) {
            const cause = result.value.error;
            throw cause instanceof Error
              ? cause
              : Object.assign(new Error(t("loadFailed"), { cause }), {
                  data: cause.data,
                });
          }
          if (result.value.data == null) throw new Error(t("loadFailed"));
        }
        if (matchingResult.status === "rejected") {
          const cause: unknown = matchingResult.reason;
          throw cause instanceof Error
            ? cause
            : new Error(t("loadFailed"), { cause });
        }
        pendingMatchingRefresh.current = false;
        setRefreshFailure(null);
        setReloadFailedVersion(null);
        setAcceptedSave(false);
        const ready = completions.current;
        completions.current = [];
        ready.forEach((complete) => complete());
        return true;
      } catch (error) {
        const failure =
          error instanceof Error ? error : new Error(t("loadFailed"));
        setRefreshFailure(failure);
        return false;
      } finally {
        refreshLease.current = null;
        setRefreshing(false);
      }
    };
    refreshLease.current = refresh();
    return refreshLease.current;
  };
  const invalidate = async (onReady?: () => void) => {
    setAcceptedSave(true);
    pendingMatchingRefresh.current = true;
    if (onReady) completions.current.push(onReady);
    await refreshCatalogue();
  };
  const batchUpdate = api.admin.batchUpdateSubjects.useMutation({
    onSuccess: () => invalidate(),
    onError: acceptQueued,
    onSettled: release,
  });
  const reorder = api.admin.reorderCatalogue.useMutation({
    onSuccess: () => invalidate(),
    onError: acceptQueued,
    onSettled: release,
  });
  const [savingLevelField, setSavingLevelField] = useState<string | null>(null);
  const levelFieldReadOnly = (fieldKey: string) =>
    writesBlocked || savingLevelField === fieldKey;
  const updateLevel = api.admin.updateSubjectLevel.useMutation({
    onSuccess: (_data, variables) => {
      const id = variables?.id ?? pendingLevelIdRef.current;
      if (id) {
        setConflictLevelIds((current) => {
          if (!current[id]) return current;
          const next = { ...current };
          delete next[id];
          return next;
        });
      }
      return invalidate(() => {
        if (id) {
          setLevelSyncNonces((current) => ({
            ...current,
            [id]: (current[id] ?? 0) + 1,
          }));
        }
      });
    },
    onError: (error, variables) => {
      acceptQueued(error);
      const id = variables?.id ?? pendingLevelIdRef.current;
      if (id && !queuedApprovalId(error) && isConflictError(error)) {
        setConflictLevelIds((current) => ({ ...current, [id]: true }));
      }
    },
    onSettled: () => {
      pendingLevelIdRef.current = null;
      setSavingLevelField(null);
      release();
    },
  });
  const reloadCatalogue = async () => {
    if (refreshLease.current || admission.current) return;
    const versionAtStart = catalogueDataVersion;
    setReloadFailedVersion(null);
    const refreshed = await refreshCatalogue();
    if (!refreshed) {
      setReloadFailedVersion(versionAtStart);
      return;
    }
    batchUpdate.reset?.();
    reorder.reset?.();
    updateLevel.reset?.();
    setConflictLevelIds({});
    setReloadVersion((version) => version + 1);
  };
  const createLevel = api.admin.createSubjectLevel.useMutation({
    onSuccess: () => invalidate(() => setNewLevel("")),
    onError: acceptQueued,
    onSettled: release,
  });
  const removeLevel = api.admin.deleteSubjectLevel.useMutation();
  const reviewText = useTranslations("actionReview");
  const importSubjects = api.admin.importSubjects.useMutation({
    onSuccess: async (result) => {
      setImportMessage(t("importResult", result));
      await invalidate();
    },
    onError: acceptQueued,
    onSettled: release,
  });
  const importGroups = api.admin.importCourseGroups.useMutation({
    onSuccess: async (result) => {
      setImportMessage(t("groupImportResult", result));
      await invalidate();
    },
    onError: acceptQueued,
    onSettled: release,
  });
  const move = (
    kind: "groups" | "levels",
    index: number,
    direction: number,
  ) => {
    const expectedIds = (
      kind === "groups" ? (groups.data ?? []) : (levels.data ?? [])
    ).map((row) => row.id);
    const targetIndex = index + direction;
    if (
      index < 0 ||
      index >= expectedIds.length ||
      targetIndex < 0 ||
      targetIndex >= expectedIds.length
    )
      return;
    const ids = [...expectedIds];
    [ids[index], ids[targetIndex]] = [ids[targetIndex]!, ids[index]!];
    const input = { kind, ids, expectedIds };
    if (!admit("reorderCatalogue", input)) return;
    reorder.mutate(input);
  };
  const casErrors = [batchUpdate.error, reorder.error, updateLevel.error].filter(
    (error) => error && !queuedApprovalId(error),
  );
  const hasLevelConflict =
    Object.keys(conflictLevelIds).length > 0 ||
    (!!updateLevel.error &&
      !queuedApprovalId(updateLevel.error) &&
      isConflictError(updateLevel.error));
  const hasCatalogueConflict =
    hasLevelConflict || casErrors.some((error) => isConflictError(error));
  const errors = [
    ...casErrors.filter((error) => !isConflictError(error)),
    ...(createLevel.error && !queuedApprovalId(createLevel.error)
      ? [createLevel.error]
      : []),
  ];
  const importMutationError =
    (importSubjects.error && !queuedApprovalId(importSubjects.error)
      ? importSubjects.error
      : undefined) ??
    (importGroups.error && !queuedApprovalId(importGroups.error)
      ? importGroups.error
      : undefined);
  const importFailure =
    importError ??
    (importMutationError
      ? localizeClientError(
          importMutationError,
          locale,
          formatClientError(importMutationError, (key) => allT(key)),
        )
      : undefined);
  return (
    <div className="space-y-6">
      {!readOnly && !denied && review.dialog}
      <div>
        <h1 className="page-title">{t("title")}</h1>
        <p className="muted mt-1">{t("intro")}</p>
      </div>
      {denied ? (
        <StatePanel
          kind="denied"
          title={t("accessDenied")}
          action={
            <Button
              disabled={refreshing || anyFetching}
              onClick={() => void refreshCatalogue()}
            >
              {t("retry")}
            </Button>
          }
        >
          {readFailure
            ? localizeClientError(
                readFailure,
                locale,
                formatClientError(readFailure, (key) => allT(key)),
              )
            : null}
        </StatePanel>
      ) : (
        <QueryFeedback
          hasData={!!catalogue}
          loading={!catalogue && !readFailure && !missingRead}
          error={!!readFailure || missingRead}
          retrying={refreshing || anyFetching}
          loadingTitle={t("loading")}
          errorTitle={t(
            acceptedSave
              ? "savedRefreshFailed"
              : catalogue
                ? "refreshFailed"
                : "loadFailed",
          )}
          errorDetail={readFailure?.message}
          retryLabel={t("retry")}
          onRetry={() => void refreshCatalogue()}
        />
      )}
      {acceptedSave && !denied && !readFailure && !missingRead && (
        <p role="status">{t("savedRefreshing")}</p>
      )}
      {catalogue && (
        <>
          {Object.values(queuedIntents).map((approvalId) => (
            <p key={approvalId} role="status" className="card p-4">
              {reviewText("queued")}{" "}
              <Link
                className="link inline-flex min-h-11 items-center lg:min-h-8"
                href={`/admin/approvals?request=${encodeURIComponent(approvalId)}`}
              >
                {reviewText("viewRequest")}
              </Link>
            </p>
          ))}
          {hasCatalogueConflict && (
            <InlineNotice
              tone="warning"
              announcement={readFailure || missingRead ? "status" : "alert"}
              action={
                <Button
                  size="compact"
                  disabled={refreshing || anyFetching || writePending}
                  onMouseDown={(event) => event.preventDefault()}
                  onClick={() => void reloadCatalogue()}
                >
                  {hasLevelConflict
                    ? academics("reload")
                    : roomOrder("refresh")}
                </Button>
              }
            >
              <p>{errorRecovery("conflict")}</p>
              {reloadFailed && !readFailure && !missingRead && (
                <p className="mt-1 text-sm">{t("refreshFailed")}</p>
              )}
            </InlineNotice>
          )}
          {errors.map((error, index) => (
            <p key={index} role="alert" className="card p-4 text-red-600">
              {localizeAccountErrorOrFallback(
                error!.message,
                locale,
                formatClientError(error, (key) => allT(key)),
              )}
            </p>
          ))}
          <section
            className="card space-y-4 p-4 sm:p-5"
            aria-labelledby="levels-heading"
          >
            <div>
              <h2 id="levels-heading" className="section-title">
                {t("levels")}
              </h2>
              <p className="text-accent-700 mt-1 font-medium">
                {t("direction")}
              </p>
              <p className="muted mt-1 text-sm">{t("snapshotHelp")}</p>
              <p id="subject-level-save-help" className="muted mt-1 text-xs">
                {saveText("blur")}
              </p>
            </div>
            <ol className="space-y-3">
              {catalogue.levels.map((level, index) => (
                <SubjectLevelRow
                  key={level.id}
                  level={level}
                  index={index}
                  totalLevels={catalogue.levels.length}
                  readOnly={readOnly}
                  writesBlocked={writesBlocked}
                  reorderPending={reorder.isPending}
                  updatePending={updateLevel.isPending}
                  savingLevelField={savingLevelField}
                  levelFieldReadOnly={levelFieldReadOnly}
                  reviewBlocked={review.blocked(level.id)}
                  conflictLocked={!!conflictLevelIds[level.id]}
                  syncNonce={reloadVersion + (levelSyncNonces[level.id] ?? 0)}
                  onUpdateLevel={(field, input) => {
                    if (!admit("updateSubjectLevel", input)) return;
                    pendingLevelIdRef.current = level.id;
                    setSavingLevelField(`${level.id}:${field}`);
                    updateLevel.mutate(input);
                  }}
                  onMove={(direction) => move("levels", index, direction)}
                  onRemove={() => {
                    if (writesBlocked || admission.current) return;
                    review.open({
                      key: level.id,
                      title: reviewText("levelTitle", {
                        name: level.name,
                      }),
                      description: reviewText("levelHelp"),
                      confirmLabel: t("remove"),
                      commit: async () => {
                        if (!admit("deleteSubjectLevel", { id: level.id }))
                          throw new Error(t("refreshFailed"));
                        try {
                          return await removeLevel.mutateAsync({
                            id: level.id,
                          });
                        } finally {
                          release();
                        }
                      },
                      refresh: () =>
                        settleRefreshes([
                          () => invalidateAndReport(utils.admin.courseGroups),
                          () => invalidateAndReport(utils.admin.subjectLevels),
                          () => invalidateAndReport(utils.admin.subjects),
                          () =>
                            invalidateAssignmentMatchingContext(utils, true),
                        ]),
                      approvalId: queuedApprovalId,
                    });
                  }}
                />
              ))}
            </ol>
            {!readOnly && (
              <form
                ref={newLevelFormRef}
                noValidate
                className="flex flex-wrap items-start gap-2"
                onSubmit={(e) => {
                  e.preventDefault();
                  if (writesBlocked || createLevel.isPending) return;
                  if (!newLevel.trim()) {
                    markNewLevelAttempted();
                    return;
                  }
                  const input = {
                    name: newLevel,
                    rank:
                      Math.max(-1, ...(levels.data ?? []).map((l) => l.rank)) +
                      1,
                  };
                  if (!admit("createSubjectLevel", input)) return;
                  resetNewLevelValidation();
                  createLevel.mutate(input);
                }}
              >
                <div className="min-w-28 flex-1">
                  <label className="block">
                    <span className="label">{t("newLevel")}</span>
                    <input
                      className="input min-h-11 w-full lg:min-h-9"
                      required
                      maxLength={60}
                      aria-invalid={
                        newLevelAttempted && !newLevel.trim() ? true : undefined
                      }
                      aria-describedby={
                        newLevelAttempted && !newLevel.trim()
                          ? "new-level-name-error"
                          : undefined
                      }
                      value={newLevel}
                      disabled={writesBlocked}
                      onChange={(e) => setNewLevel(e.target.value)}
                    />
                  </label>
                  <FieldError id="new-level-name-error">
                    {newLevelAttempted && !newLevel.trim()
                      ? validationText("enterName")
                      : null}
                  </FieldError>
                </div>
                <button
                  type="submit"
                  className="btn-secondary mt-6 min-h-11 lg:min-h-9"
                  disabled={writesBlocked || createLevel.isPending}
                >
                  {t("addLevel")}
                </button>
              </form>
            )}
          </section>
          {/* The server owns the level-first signup order; filters retain it. */}
          <CourseCatalogueTable
            viewReady={viewReady && !readFailure && !missingRead}
            viewEnabled={!denied}
            ownsPageScroll
            reloadVersion={reloadVersion}
            subjects={catalogue.variants}
            levels={catalogue.levels}
            readOnly={readOnly}
            pending={writesBlocked || batchUpdate.isPending}
            onApply={async (input) => {
              if (!admit("batchUpdateSubjects", input))
                throw new Error(t("refreshFailed"));
              await batchUpdate.mutateAsync(input);
            }}
          />
          <section className="space-y-4" aria-labelledby="groups-heading">
            <div className="flex flex-wrap items-center justify-between gap-3">
              <h2 id="groups-heading" className="section-title">
                {t("groups")}
              </h2>
              {!readOnly && (
                <button
                  type="button"
                  className="btn-primary min-h-11 lg:min-h-9"
                  disabled={writesBlocked}
                  onClick={() => setEditing("new")}
                >
                  {t("addGroup")}
                </button>
              )}
            </div>
            {editing === "new" && (
              <div className="card p-4 sm:p-5">
                <GroupEditor
                  levels={catalogue.levels}
                  variants={catalogue.variants}
                  done={() => setEditing(null)}
                  invalidate={invalidate}
                  blocked={writesBlocked}
                  admit={admit}
                  release={release}
                  onQueued={acceptQueued}
                  isQueued={isQueued}
                />
              </div>
            )}
            {catalogue.groups.map((group, index) => (
              <article className="card space-y-3 p-4 sm:p-5" key={group.id}>
                <div className="grid items-center gap-3 lg:grid-cols-[minmax(0,1fr)_auto]">
                  <div className="min-w-0 space-y-3">
                    <h3 className="font-semibold">{group.name}</h3>
                    {editing !== group.id && (
                      <ul className="flex flex-wrap gap-2">
                        {group.subjects.map((subject) => (
                          <li className="badge-slate" key={subject.id}>
                            {subject.name}
                            {!subject.active && ` · ${t("inactive")}`}
                          </li>
                        ))}
                      </ul>
                    )}
                  </div>
                  {!readOnly && (
                    <div className="flex gap-2">
                      <button
                        type="button"
                        className="btn-secondary min-h-11 lg:min-h-9"
                        aria-label={t("moveUp", { name: group.name })}
                        disabled={
                          writesBlocked || index === 0 || reorder.isPending
                        }
                        onClick={() => move("groups", index, -1)}
                      >
                        ↑
                      </button>
                      <button
                        type="button"
                        className="btn-secondary min-h-11 lg:min-h-9"
                        aria-label={t("moveDown", { name: group.name })}
                        disabled={
                          writesBlocked ||
                          index === catalogue.groups.length - 1 ||
                          reorder.isPending
                        }
                        onClick={() => move("groups", index, 1)}
                      >
                        ↓
                      </button>
                      <button
                        type="button"
                        className="btn-secondary min-h-11 lg:min-h-9"
                        disabled={writesBlocked}
                        onClick={() => setEditing(group.id)}
                      >
                        {t("edit")}
                      </button>
                    </div>
                  )}
                </div>
                {editing === group.id ? (
                  <GroupEditor
                    group={group}
                    levels={catalogue.levels}
                    variants={catalogue.variants}
                    done={() => setEditing(null)}
                    invalidate={invalidate}
                    blocked={writesBlocked}
                    admit={admit}
                    release={release}
                    onQueued={acceptQueued}
                    isQueued={isQueued}
                  />
                ) : null}
              </article>
            ))}
            {catalogue.groups.length === 0 && !readFailure && !missingRead && (
              <p className="card p-5 text-slate-500">{t("empty")}</p>
            )}
          </section>
          {!readOnly && (
            <section className="card space-y-3 p-4">
              <h2 className="section-title">{t("import")}</h2>
              <p className="muted text-sm">{t("importHelp")}</p>
              <a
                className="link inline-flex min-h-11 items-center"
                href="/examples/course-groups.json"
                download
              >
                {t("importExample")}
              </a>
              <label className="block">
                <span className="label">{t("importFile")}</span>
                <input
                  className="min-h-11 max-w-full"
                  type="file"
                  accept=".json,application/json,.csv,text/csv"
                  disabled={
                    writesBlocked ||
                    readingImport ||
                    importSubjects.isPending ||
                    importGroups.isPending
                  }
                  onChange={async (event) => {
                    const input = event.currentTarget;
                    const file = input.files?.[0];
                    if (!file) return;
                    if (
                      !admit("readImport", { name: file.name, size: file.size })
                    )
                      return;
                    setImportError(null);
                    setImportMessage("");
                    importSubjects.reset();
                    importGroups.reset();
                    setReadingImport(true);
                    let submitted = false;
                    try {
                      if (file.size > MAX_IMPORT_BYTES) {
                        setImportError(
                          t("importInvalid", { detail: t("importTooLarge") }),
                        );
                        return;
                      }
                      const text = await file.text();
                      if (!availability.current) return;
                      if (file.name.toLowerCase().endsWith(".json")) {
                        const input = parseCourseImport(text);
                        if (isQueued("importCourseGroups", input)) return;
                        admittedIntent.current = catalogueIntent(
                          "importCourseGroups",
                          input,
                        );
                        importGroups.mutate(input);
                        submitted = true;
                      } else if (file.name.toLowerCase().endsWith(".csv")) {
                        const rows = text
                          .split(/\r?\n/)
                          .map((line) =>
                            line.split(",").map((cell) => cell.trim()),
                          )
                          .filter(
                            ([name]) => name && name.toLowerCase() !== "name",
                          )
                          .map(([name, level]) => ({
                            name: name!,
                            level: level ?? undefined,
                          }));
                        if (!rows.length) {
                          setImportError(
                            t("importInvalid", { detail: t("importEmpty") }),
                          );
                          return;
                        }
                        const input = { subjects: rows };
                        if (isQueued("importSubjects", input)) return;
                        admittedIntent.current = catalogueIntent(
                          "importSubjects",
                          input,
                        );
                        importSubjects.mutate(input);
                        submitted = true;
                      } else {
                        setImportError(
                          t("importInvalid", { detail: t("importFileType") }),
                        );
                        return;
                      }
                    } catch (error) {
                      const clientError: ClientErrorLike =
                        typeof error === "string"
                          ? { message: error }
                          : typeof error === "object" && error !== null
                            ? error
                            : undefined;
                      setImportError(
                        t("importInvalid", {
                          detail: localizeClientError(
                            clientError,
                            locale,
                            errorRecovery("badRequest"),
                          ),
                        }),
                      );
                    } finally {
                      // Reset even after a failure so selecting the same corrected file triggers change.
                      input.value = "";
                      setReadingImport(false);
                      if (!submitted) release();
                    }
                  }}
                />
              </label>
              {importMessage && <p role="status">{importMessage}</p>}
              {importFailure && (
                <p role="alert" className="text-sm break-words text-red-600">
                  {importFailure}
                </p>
              )}
            </section>
          )}
        </>
      )}
    </div>
  );
}

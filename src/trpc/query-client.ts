import {
  defaultShouldDehydrateQuery,
  QueryClient,
  MutationCache,
} from "@tanstack/react-query";
import { TRPCClientError } from "@trpc/client";
import type { AppRouter } from "~/server/api/root";
import SuperJSON from "superjson";
import { installSessionReadReceipts } from "~/lib/session-read-receipts";

/**
 * Operations outside the `admin.*`, `program.*`, `approval.*`, and `account.*`
 * prefixes that are still approval-governed management writes and should trigger
 * the admin save toast. Maintained in parity with `APPROVAL_OPERATIONS` in
 * `src/lib/approval-policy.ts` (verified by unit test) so every client bundle
 * avoids pulling in the full server/client approval policy module.
 */
export const NON_PREFIX_ADMIN_SAVE_OPERATIONS = new Set([
  "corrections.correctAttendance",
  "corrections.correctPatrol",
  "departure.setState",
  "historicalAcademics.correctBatch",
  "home.createNews",
  "home.createPage",
  "home.createSection",
  "home.deleteNews",
  "home.deletePage",
  "home.deleteSection",
  "home.removeNewsTranslation",
  "home.removeSectionTranslation",
  "home.reorderPages",
  "home.reorderSections",
  "home.setAboutMode",
  "home.setContent",
  "home.setImageAlt",
  "home.setLayout",
  "home.setNewsTranslation",
  "home.setPageTitle",
  "home.setSectionTranslation",
  "home.updateNews",
  "home.updatePage",
  "home.updateSection",
  "i18n.deleteLanguage",
  "i18n.reorderLanguages",
  "i18n.setLanguageEnabled",
  "interviewManagement.complete",
  "interviewManagement.qualify",
  "localization.setString",
  "messaging.moderate",
  "messaging.restrict",
  "messaging.setPermission",
  "recovery.restoreCheckpoint",
  "recovery.voidAdmission",
  "schoolHours.save",
  "student.decideAppeal",
  "student.resetCalendarDay",
  "student.resetCalendarHoliday",
  "student.setCalendarDay",
  "student.setCalendarHoliday",
  "student.setFeedbackSettings",
  "student.updateCalendarHoliday",
  "studentWorkflow.assign",
  "studentWorkflow.headEditSignup",
  "studentWorkflow.headUnassign",
  "studentWorkflow.resolveReview",
  "studentWorkflow.resolveSignupAppeal",
  "studentWorkflow.setRequestInvalidity",
  "subjectAvailability.setWillingness",
  "translationReview.decide",
  "tutor.decideInterview",
]);

/** Authentication/authorization failures cannot succeed by repeating the same request.
 * Transient network/server failures retain a small bounded retry budget. */
export function retryQuery(failureCount: number, error: Error) {
  if (error instanceof TRPCClientError) {
    const code = (error as TRPCClientError<AppRouter>).data?.code;
    if (
      code === "UNAUTHORIZED" ||
      code === "FORBIDDEN" ||
      code === "PRECONDITION_FAILED"
    )
      return false;
  }
  return failureCount < 2;
}

/** Preparation tickets and read-like mutations are not saved changes. */
export function isAdminSaveMutation(key: readonly unknown[] | undefined) {
  const path = key?.[0];
  if (!Array.isArray(path) || !path.every((part) => typeof part === "string"))
    return false;
  const operation = path.join(".");
  if (
    [
      "account.requestEmailChange",
      "account.requestPasswordChangeCode",
    ].includes(operation)
  )
    return false;
  return (
    NON_PREFIX_ADMIN_SAVE_OPERATIONS.has(operation) ||
    ["admin", "program", "approval", "account"].includes(String(path[0]))
  );
}

/**
 * Explicit mutation metadata for suppressing global admin error toasts when a
 * component owns its own error toast / inline recovery surface.
 */
export const COMPONENT_OWNED_ERROR_META = {
  errorToastOwner: "component",
} as const;

function hasComponentOwnedErrorToast(
  meta: Record<string, unknown> | undefined,
): boolean {
  return (
    meta?.errorToastOwner === "component" ||
    meta?.suppressGlobalErrorToast === true
  );
}

type AdminSaveResultDetail =
  | { kind: "success" }
  | { kind: "error"; message: string; errorKey?: string };

function emitSaveResult(detail: AdminSaveResultDetail) {
  window.dispatchEvent(new CustomEvent("admin-save-result", { detail }));
}

function resolveMutationErrorKey(mutation: {
  mutationId?: number;
  options: {
    mutationKey?: readonly unknown[];
    meta?: Record<string, unknown>;
  };
}): string | undefined {
  const explicitKey = mutation.options.meta?.errorKey;
  if (typeof explicitKey === "string" && explicitKey.trim().length > 0) {
    return explicitKey.trim();
  }
  const path = mutation.options.mutationKey?.[0];
  const operation =
    Array.isArray(path) && path.every((part) => typeof part === "string")
      ? path.join(".")
      : null;
  if (operation && typeof mutation.mutationId === "number") {
    return `${operation}#${mutation.mutationId}`;
  }
  if (operation) return operation;
  if (typeof mutation.mutationId === "number") {
    return `mutation#${mutation.mutationId}`;
  }
  return undefined;
}

export const createQueryClient = () => {
  const client = new QueryClient({
    mutationCache: new MutationCache({
      onSuccess(_data, _variables, _context, mutation) {
        if (
          typeof window !== "undefined" &&
          window.location.pathname.startsWith("/admin") &&
          isAdminSaveMutation(mutation.options.mutationKey)
        )
          emitSaveResult({ kind: "success" });
      },
      onError(error, _variables, _context, mutation) {
        if (typeof window !== "undefined" && error instanceof TRPCClientError) {
          const id = (error as TRPCClientError<AppRouter>).data?.approvalId;
          if (id) {
            window.dispatchEvent(
              new CustomEvent("approval-queued", { detail: id }),
            );
            return;
          }
        }
        if (
          typeof window !== "undefined" &&
          window.location.pathname.startsWith("/admin") &&
          isAdminSaveMutation(mutation.options.mutationKey) &&
          !hasComponentOwnedErrorToast(mutation.options.meta)
        )
          emitSaveResult({
            kind: "error",
            message: error.message,
            errorKey: resolveMutationErrorKey(mutation),
          });
      },
    }),
    defaultOptions: {
      queries: {
        // With SSR, we usually want to set some default staleTime
        // above 0 to avoid refetching immediately on the client
        staleTime: 30 * 1000,
        retry: retryQuery,
        // The provider verifies identity first, then refreshes active queries.
        refetchOnWindowFocus: false,
      },
      dehydrate: {
        serializeData: SuperJSON.serialize,
        shouldDehydrateQuery: (query) =>
          defaultShouldDehydrateQuery(query) ||
          query.state.status === "pending",
      },
      hydrate: {
        deserializeData: SuperJSON.deserialize,
      },
    },
  });
  // Subscribe before consumers can start reads; a later effect cannot replay
  // denial/admission history. Existing cache callbacks and options stay owned here.
  installSessionReadReceipts(client);
  return client;
};

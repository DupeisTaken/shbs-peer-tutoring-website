"use client";

import { useCallback, useEffect, useRef, useState } from "react";
import { useTranslations } from "next-intl";
import { api, type RouterOutputs } from "~/trpc/react";
import { Button } from "~/app/_components/ui/button";
import {
  FieldError,
  useFormValidation,
} from "~/app/_components/ui/form-validation";
import { FieldRequirement } from "~/app/_components/field-requirement";
import {
  FormActions,
  InlineNotice,
  StatePanel,
} from "~/app/_components/ui/patterns";
import { QueryFeedback } from "~/app/_components/ui/query-feedback";
import { useSafeLocale } from "~/app/_components/use-safe-locale";
import {
  localizeClientError,
  type LocalizableClientError,
} from "~/lib/account-error-message";

type Review = RouterOutputs["studentWorkflow"]["inspectSignupAppeal"];

/** Email proof starts in a fragment, is removed from visible history and lives
 * only in memory. Every inspection is a read-only POST, never a proof-bearing GET. */
export function SignupAppeal({ token = "" }: { token?: string }) {
  return <AppealCapability key={token} token={token} />;
}

function AppealCapability({ token }: { token: string }) {
  const t = useTranslations("signupAppeal");
  const [capability, setCapability] = useState(token);
  const [initialized, setInitialized] = useState(!!token);
  // Persist initial fragment adoption across React Strict Mode effect replays after the hash is cleared.
  const adopted = useRef(!!token);
  useEffect(() => {
    if (token) return;
    const takeFragment = () => {
      const proof =
        new URLSearchParams(window.location.hash.slice(1)).get("token") ?? "";
      if (!proof && adopted.current) return;
      adopted.current = true;
      if (proof) {
        setCapability(proof);
        window.history.replaceState(
          window.history.state,
          "",
          window.location.pathname + window.location.search,
        );
      }
      setInitialized(true);
    };
    // External browser URL changes must be adopted after hydration, never during SSR.
    takeFragment();
    window.addEventListener("hashchange", takeFragment);
    return () => window.removeEventListener("hashchange", takeFragment);
  }, [token]);
  if (!initialized) return <StatePanel kind="loading" title={t("loading")} />;
  // Proof identity owns every read, draft and accepted receipt. Replacing a URL
  // capability cannot inherit an old request's mutation callbacks or recovery.
  return <AppealInstance key={capability} capability={capability} />;
}

function AppealInstance({ capability }: { capability: string }) {
  const t = useTranslations("signupAppeal");
  const validationText = useTranslations("formValidation");
  const locale = useSafeLocale();
  const { containerRef, attempted, markAttempted } =
    useFormValidation<HTMLFormElement>();
  const validToken = /^[a-f0-9]{64}$/.test(capability);
  const inspector = api.studentWorkflow.inspectSignupAppeal.useMutation();
  const { mutateAsync: inspect } = inspector;
  const [record, setRecord] = useState<Review | null>(null);
  const [readFailure, setReadFailure] = useState<Error | null>(null);
  const readOwner = useRef({ active: true, sequence: 0 });
  const mutation = api.studentWorkflow.appealSignup.useMutation();
  const [reason, setReason] = useState("");
  const [working, setWorking] = useState(false);
  const [accepted, setAccepted] = useState(false);
  const [failure, setFailure] = useState<string | null>(null);
  const [revoked, setRevoked] = useState(false);
  const admitted = useRef(false);
  const attempt = useRef<{ reason: string; clientKey: string } | null>(null);
  const read = useCallback(
    (proof: string) => {
      const owner = readOwner.current;
      const sequence = ++owner.sequence;
      // Completion handlers synchronize external POST results. Starting a read
      // does not reset the retained record or mutate render state.
      return inspect({ token: proof }).then((fresh) => {
        if (owner.active && sequence === owner.sequence) {
          setRecord(fresh);
          setReadFailure(null);
          setRevoked(false);
        }
        return { data: fresh, error: undefined };
      }, (error: unknown) => {
        const failure =
          error instanceof Error ? error : new Error("Read failed");
        if (owner.active && sequence === owner.sequence) {
          const code =
            typeof error === "object" && error !== null && "data" in error
              ? (error.data as { code?: string } | null)?.code
              : undefined;
          if (
            code &&
            ["BAD_REQUEST", "NOT_FOUND", "FORBIDDEN", "UNAUTHORIZED"].includes(
              code,
            )
          ) {
            setRevoked(true);
            setRecord(null);
          }
          setReadFailure(failure);
        }
        return { data: undefined, error: failure };
      });
    },
    [inspect],
  );
  useEffect(() => {
    const owner = readOwner.current;
    owner.active = true;
    if (validToken) void read(capability);
    return () => {
      owner.active = false;
      owner.sequence++;
    };
  }, [validToken, capability, read]);
  if (!validToken || revoked)
    return <StatePanel kind="denied" title={t("invalid")} />;
  const feedback = (
    <QueryFeedback
      hasData={!!record}
      loading={!record}
      error={!!readFailure}
      retrying={inspector.isPending}
      loadingTitle={t("loading")}
      errorTitle={t("loadFailed")}
      retryLabel={t("retry")}
      onRetry={() => void read(capability)}
    />
  );
  if (!record) return feedback;
  const source = record;
  const state = source.appeal?.state;
  const submit = async () => {
    if (
      admitted.current ||
      accepted ||
      !source.canAppeal ||
      readFailure
    )
      return;
    if (!reason.trim()) {
      markAttempted();
      return;
    }
    admitted.current = true;
    setWorking(true);
    setFailure(null);
    attempt.current ??= {
      reason: reason.trim(),
      clientKey: crypto.randomUUID(),
    };
    const proof = capability;
    try {
      await mutation.mutateAsync({ token: proof, ...attempt.current });
      if (!readOwner.current.active) return;
      setAccepted(true);
      // Refresh failures recover with a read, never by resubmitting an accepted appeal.
      const fresh = await read(capability);
      if (fresh.error) setFailure(t("loadFailed"));
    } catch (error) {
      if (readOwner.current.active) {
        const clientError: LocalizableClientError =
          typeof error === "string"
            ? error
            : typeof error === "object" && error !== null
              ? error
              : undefined;
        setFailure(localizeClientError(clientError, locale, t("saveFailed")));
      }
    } finally {
      admitted.current = false;
      setWorking(false);
    }
  };
  return (
    <section className="card space-y-5 p-6">
      {feedback}
      {state && (
        <InlineNotice
          tone={state === "REJECTED" ? "warning" : "info"}
          announcement="status"
        >
          {t(
            state === "PENDING"
              ? "pending"
              : state === "ACCEPTED"
                ? "accepted"
                : "rejected",
          )}
        </InlineNotice>
      )}
      {source.appeal && (
        <blockquote className="rounded-lg border border-slate-200 bg-slate-50 p-4 text-sm break-words whitespace-pre-wrap">
          {source.appeal.reason}
        </blockquote>
      )}
      {accepted && (
        <InlineNotice
          tone="success"
          announcement="status"
          action={
            readFailure ? (
              <Button onClick={() => void read(capability)}>
                {t("retry")}
              </Button>
            ) : undefined
          }
        >
          {t("submitted")}
        </InlineNotice>
      )}
      {failure && (
        <InlineNotice tone="error" announcement="alert">
          {failure}
        </InlineNotice>
      )}
      {!source.canAppeal && !source.appeal && (
        <InlineNotice>{t("closed")}</InlineNotice>
      )}
      {source.canAppeal && state !== "PENDING" && !accepted && (
        <form
          ref={containerRef}
          noValidate
          className="space-y-4"
          onSubmit={(event) => {
            event.preventDefault();
            void submit();
          }}
        >
          <fieldset
            disabled={working || mutation.isPending || !!readFailure}
            className="space-y-4"
            aria-busy={working || mutation.isPending}
          >
            <div>
              <label className="block space-y-1">
                <span className="label">
                  {t("reason")}
                  <FieldRequirement state="required" />
                </span>
                <textarea
                  className="input min-h-32"
                  rows={5}
                  required
                  maxLength={2000}
                  value={reason}
                  aria-invalid={attempted && !reason.trim() ? true : undefined}
                  aria-describedby={
                    attempted && !reason.trim()
                      ? "signup-appeal-reason-error"
                      : undefined
                  }
                  onChange={(event) => {
                    setReason(event.target.value);
                    attempt.current = null;
                  }}
                />
              </label>
              <FieldError id="signup-appeal-reason-error">
                {attempted && !reason.trim()
                  ? validationText("enterReason")
                  : null}
              </FieldError>
            </div>
            <FormActions>
              <Button type="submit" variant="primary">
                {t(working ? "submitting" : "submit")}
              </Button>
            </FormActions>
          </fieldset>
        </form>
      )}
    </section>
  );
}

"use client";

import { useRef, useState } from "react";
import { useTimeZone, useTranslations } from "next-intl";

import { api } from "~/trpc/react";
import { localizeAccountErrorOrFallback } from "~/lib/account-error-message";
import { useSafeLocale } from "~/app/_components/use-safe-locale";
import { StatusToast } from "~/app/_components/ui/top-toast";
import { invalidateAndReport } from "~/lib/invalidate-refresh";
import { settleRefreshes } from "~/lib/settle-refreshes";
import {
  parseProgramDateTime,
  programDateTimeInput,
} from "~/lib/program-time";

import { localizeInterviewError } from "./interview-shared";

export function HeadScheduler({
  applicationId,
  current,
  updatedAt,
}: {
  applicationId: string;
  current: Date | null;
  updatedAt: Date | string;
}) {
  const t = useTranslations();
  const locale = useSafeLocale();
  const utils = api.useUtils();
  const timeZone = useTimeZone();
  const serverValue = current ? programDateTimeInput(current, timeZone) : "";
  const [inputError, setInputError] = useState("");
  const [reloading, setReloading] = useState(false);
  const [version, setVersion] = useState<Date>(() => new Date(updatedAt));
  const [savedValue, setSavedValue] = useState(serverValue);
  const [value, setValue] = useState(serverValue);
  const saveAdmittedRef = useRef(false);
  const reloadAdmittedRef = useRef(false);
  const save = api.tutor.setInterviewTime.useMutation({
    onSuccess: async (updated, variables) => {
      try {
        if (updated?.updatedAt) setVersion(new Date(updated.updatedAt));
        if (variables !== undefined) {
          const interviewAt = variables.interviewAt;
          setSavedValue(
            interviewAt instanceof Date ||
              typeof interviewAt === "string" ||
              typeof interviewAt === "number"
              ? programDateTimeInput(new Date(interviewAt), timeZone)
              : "",
          );
        }
        await settleRefreshes([
          () => invalidateAndReport(utils.tutor.myInterviews),
          ...(utils.personalSchedule?.interviews
            ? [() => invalidateAndReport(utils.personalSchedule.interviews)]
            : []),
          ...(utils.admin?.tutorApplications
            ? [() => invalidateAndReport(utils.admin.tutorApplications)]
            : []),
          ...(utils.interviewManagement?.options
            ? [() => invalidateAndReport(utils.interviewManagement.options)]
            : []),
        ]).catch(() => undefined);
      } finally {
        saveAdmittedRef.current = false;
      }
    },
    onError: () => {
      saveAdmittedRef.current = false;
    },
    onSettled: () => {
      saveAdmittedRef.current = false;
    },
  });
  const propUpdatedAt = new Date(updatedAt);
  if (
    propUpdatedAt.getTime() > version.getTime() &&
    value === savedValue &&
    !save.error &&
    !inputError &&
    !save.isPending &&
    !reloading
  ) {
    setVersion(propUpdatedAt);
    setValue(serverValue);
    setSavedValue(serverValue);
  }

  const reloadCurrent = async () => {
    if (
      saveAdmittedRef.current ||
      reloadAdmittedRef.current ||
      save.isPending ||
      reloading
    ) {
      return;
    }
    reloadAdmittedRef.current = true;
    setReloading(true);
    setInputError("");
    try {
      const rows = await utils.tutor.myInterviews.fetch(undefined, {
        staleTime: 0,
      });
      const latest = rows.find((row) => row.id === applicationId);
      if (!latest) throw new Error(t("tutor.tasks.loadError"));
      const latestValue = latest.interviewAt
        ? programDateTimeInput(latest.interviewAt, timeZone)
        : "";
      setVersion(new Date(latest.updatedAt));
      setValue(latestValue);
      setSavedValue(latestValue);
      save.reset();
    } catch (error) {
      setInputError(
        error instanceof Error
          ? localizeInterviewError(error, locale, t, [
              t("tutor.tasks.loadError"),
            ])
          : t("tutor.tasks.loadError"),
      );
    } finally {
      reloadAdmittedRef.current = false;
      setReloading(false);
    }
  };

  return (
    <div className="mt-2 flex flex-wrap items-center gap-2">
      <input
        type="datetime-local"
        className="input min-h-11 w-auto max-w-full lg:min-h-10"
        aria-label={t("tutor.interviews.setTime")}
        value={value}
        disabled={save.isPending || reloading}
        onChange={(e) => {
          setValue(e.target.value);
          setInputError("");
          // A new draft clears feedback from the previous submission.
          if (!save.isPending && (save.isSuccess || save.error)) save.reset();
        }}
      />
      <button
        type="button"
        className="btn-primary btn-sm min-h-11 lg:min-h-10"
        disabled={save.isPending || reloading}
        onClick={() => {
          if (
            saveAdmittedRef.current ||
            reloadAdmittedRef.current ||
            save.isPending ||
            reloading
          ) {
            return;
          }
          let interviewAt: Date | null;
          try {
            interviewAt = value ? parseProgramDateTime(value, timeZone) : null;
          } catch (error) {
            setInputError(
              error instanceof Error
                ? localizeAccountErrorOrFallback(
                    error.message,
                    locale,
                    t("workflows.invalidDate"),
                  )
                : t("workflows.invalidDate"),
            );
            return;
          }
          saveAdmittedRef.current = true;
          setInputError("");
          save.mutate({
            applicationId,
            interviewAt,
            expectedUpdatedAt: version,
          });
        }}
      >
        {save.isPending
          ? t("tutor.interviews.saving")
          : t("tutor.interviews.setTime")}
      </button>
      <button
        type="button"
        className="btn-secondary btn-sm min-h-11 lg:min-h-10"
        disabled={save.isPending || reloading}
        onClick={() => {
          if (
            saveAdmittedRef.current ||
            reloadAdmittedRef.current ||
            save.isPending ||
            reloading
          ) {
            return;
          }
          setValue(serverValue);
          setSavedValue(serverValue);
          setVersion(new Date(updatedAt));
          setInputError("");
          save.reset();
        }}
      >
        {t("common.cancel")}
      </button>
      {save.error && (
        <button
          type="button"
          className="btn-secondary btn-sm min-h-11 lg:min-h-10"
          disabled={save.isPending || reloading}
          onClick={() => void reloadCurrent()}
        >
          {t("tutor.tasks.retry")}
        </button>
      )}
      {inputError && (
        <StatusToast
          tone="error"
          announcement="alert"
          onDismiss={() => setInputError("")}
        >
          {inputError}
        </StatusToast>
      )}
      {save.error && (
        <StatusToast tone="error" announcement="alert" autoDismiss={false}>
          {localizeInterviewError(save.error, locale, t)}
        </StatusToast>
      )}
      {save.isSuccess && (
        <StatusToast
          tone="success"
          announcement="status"
          onDismiss={() => save.reset?.()}
        >
          {t("tutor.interviews.saved")}
        </StatusToast>
      )}
    </div>
  );
}

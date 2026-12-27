"use client";

import { useRef, useState } from "react";
import { useTranslations } from "next-intl";

import { FieldError, useFormValidation } from "~/app/_components/ui/form-validation";
import { useSafeLocale } from "~/app/_components/use-safe-locale";
import { localizeClientError } from "~/lib/account-error-message";
import { formatClientError } from "~/lib/client-error-message";
import { api } from "~/trpc/react";

/** Appeal form for a suspended account. Hidden once an appeal is pending; re-shown if a prior one
 *  was denied (they may appeal again). */
export function SuspendedAppeal({
  pending,
  denied,
}: {
  pending: boolean;
  denied: boolean;
}) {
  const t = useTranslations();
  const validationText = useTranslations("formValidation");
  const locale = useSafeLocale();
  const [message, setMessage] = useState("");
  const { formRef, attempted, markAttempted, resetValidation } =
    useFormValidation<HTMLDivElement>();
  const admitted = useRef(false);
  const submit = api.account.submitAppeal.useMutation({
    onSettled: () => {
      admitted.current = false;
    },
  });

  if (pending || submit.isSuccess) {
    return (
      <p role="status" className="text-sm text-amber-700">
        {t("suspended.appealPending")}
      </p>
    );
  }

  const messageInvalid = message.trim().length === 0;

  return (
    <div ref={formRef} className="space-y-4">
      {denied && (
        <p className="text-sm text-red-600">{t("suspended.appealDenied")}</p>
      )}
      <div>
        <label className="label" htmlFor="appeal-msg">
          {t("suspended.appealHeading")}
        </label>
        <textarea
          id="appeal-msg"
          value={message}
          disabled={submit.isPending}
          aria-invalid={attempted && messageInvalid ? true : undefined}
          aria-describedby={
            attempted && messageInvalid ? "appeal-msg-error" : undefined
          }
          onChange={(e) => setMessage(e.target.value)}
          rows={4}
          maxLength={1000}
          placeholder={t("suspended.appealPlaceholder")}
          className="textarea w-full"
        />
        <FieldError id="appeal-msg-error">
          {attempted && messageInvalid ? validationText("enterMessage") : null}
        </FieldError>
      </div>
      {submit.error && (
        <p role="alert" className="text-sm text-red-600">
          {localizeClientError(
            submit.error,
            locale,
            formatClientError(submit.error, (key) => t(key)),
          )}
        </p>
      )}
      <button
        type="button"
        className="btn-primary"
        disabled={submit.isPending}
        onClick={() => {
          if (admitted.current || submit.isPending) return;
          if (messageInvalid) {
            markAttempted();
            return;
          }
          admitted.current = true;
          resetValidation();
          submit.mutate({ message: message.trim() });
        }}
      >
        {submit.isPending ? t("suspended.submitting") : t("suspended.submit")}
      </button>
    </div>
  );
}

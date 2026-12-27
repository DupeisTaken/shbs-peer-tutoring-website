"use client";

import { useState } from "react";
import {
  useSessionAccessDenied,
  useSessionPageScroll,
  useSessionViewState,
} from "~/app/_components/session-view-state";
import { viewEnum } from "~/lib/session-view-state";
import { useTranslations } from "next-intl";
import { FieldDialog } from "~/app/_components/signup-field-dialog";
import { SignupContactSettings } from "~/app/_components/signup-contact-settings";
import { ProgramNameSettings } from "~/app/_components/program-name-settings";
import { DEFAULT_TUTEE_CONTACT_CONFIG } from "~/lib/signup-contact-config";
import { api } from "~/trpc/react";
import { localizeAccountErrorOrFallback } from "~/lib/account-error-message";
import { formatClientError } from "~/lib/client-error-message";
import { useSafeLocale } from "~/app/_components/use-safe-locale";
import { useReadOnly } from "~/app/_components/read-only";
import { InlineNotice, StatePanel } from "~/app/_components/ui/patterns";
import { StatusToast } from "~/app/_components/ui/top-toast";
import { SectionTabs } from "~/app/_components/ui/section-tabs";
import { DisclosureSection } from "~/app/_components/ui/disclosure-section";
import {
  SIGNUP_FIELDS,
  type SignupFormKind,
  type FieldState,
} from "~/lib/signup-fields";

export default function SignupFormsPage() {
  const t = useTranslations("signupFields");
  const allText = useTranslations();
  const locale = useSafeLocale();
  const readOnly = useReadOnly();
  const approvals = useTranslations("approvals");
  const query = api.program.signupFieldSettings.useQuery(undefined, {
    enabled: !readOnly,
  });
  const names = api.program.nameFieldSettings.useQuery(undefined, {
    enabled: !readOnly,
  });
  const utils = api.useUtils();
  const denied = useSessionAccessDenied(query);
  const namesDenied = useSessionAccessDenied(names);
  const [form, setForm] = useSessionViewState<SignupFormKind>({
    id: "signup-forms.form.v1",
    initialState: "tutee",
    parse: viewEnum(["tutee", "tutor"]),
    enabled: !readOnly && !denied,
  });
  useSessionPageScroll({
    id: "signup-forms",
    scope: form,
    ready: !!query.data && !!names.data,
    enabled: !readOnly && !denied && !namesDenied,
  });
  const [edit, setEdit] = useState<{ field: string; state: FieldState } | null>(
    null,
  );
  const [saved, setSaved] = useState(false);
  const [editGeneration, setEditGeneration] = useState(0);
  const [reloading, setReloading] = useState(false);
  const [reloadError, setReloadError] = useState<string | null>(null);
  const save = api.program.setSignupField.useMutation({
    onSuccess: async () => {
      await Promise.all([
        utils.program.signupFieldSettings.invalidate(),
        utils.tutee.signupOptions.invalidate(),
        utils.application.options.invalidate(),
      ]);
      setEdit(null);
      setSaved(true);
    },
  });
  const localizeError = (
    err: { message?: string | null; data?: { code?: string | null } | null } | null | undefined,
    fallback = t("loadFailed"),
  ) =>
    localizeAccountErrorOrFallback(
      err?.message,
      locale,
      err?.data?.code ? formatClientError(err, allText) : fallback,
    );
  if (readOnly)
    return (
      <div className="max-w-3xl space-y-5">
        <header>
          <h1 className="page-title">{t("title")}</h1>
        </header>
        <StatePanel
          kind="denied"
          title={allText("participantRecovery.accessDenied")}
        >
          {t("readOnly")}
        </StatePanel>
      </div>
    );
  if (query.isLoading) return <p role="status">{t("loading")}</p>;
  if (denied || !query.data)
    return (
      <div className="max-w-3xl space-y-5">
        <header>
          <h1 className="page-title">{t("title")}</h1>
        </header>
        <div className="card space-y-3 p-5">
          <p role="alert">
            {query.error ? localizeError(query.error) : t("loadFailed")}
          </p>
          <button
            type="button"
            className="btn-secondary min-h-11 lg:min-h-10"
            onClick={() => void query.refetch()}
          >
            {t("reload")}
          </button>
        </div>
      </div>
    );
  const { fields, canEdit, secondaryEmailBindingEnabled } = query.data;
  const contactConfig =
    query.data.contactConfig ?? DEFAULT_TUTEE_CONTACT_CONFIG;
  return (
    <div className="max-w-3xl space-y-5">
      <header>
        <h1 className="page-title">{t("title")}</h1>
        <p className="muted mt-2">{t("help")}</p>
      </header>
      {/* Retain cached settings and the dialog draft beside background recovery. */}
      {query.error && (
        <InlineNotice
          tone="error"
          announcement="alert"
          action={
            <button
              type="button"
              className="btn-secondary"
              disabled={query.isFetching}
              onClick={() => void query.refetch()}
            >
              {t("reload")}
            </button>
          }
        >
          {localizeError(query.error)}
        </InlineNotice>
      )}
      <DisclosureSection title={t("requirementsHelp")} lifetime="lazy">
        <div className="space-y-2">
          <p className="text-sm font-medium">{t("lockedHelp")}</p>
          <p className="muted text-sm">{t("conditionalHelp")}</p>
          <p className="muted text-sm">
            {t(secondaryEmailBindingEnabled ? "emailEnabled" : "emailDisabled")}
          </p>
        </div>
      </DisclosureSection>
      {canEdit && query.data.canApply === false && (
        <p className="muted text-sm">{approvals("sensitiveHelp")}</p>
      )}
      {!canEdit && (
        <p role="status" className="muted">
          {t("readOnly")}
        </p>
      )}
      {/* These controls switch content panels; arrow navigation must not commit a selection. */}
      <SectionTabs
        label={t("form")}
        items={(["tutee", "tutor"] as const).map((value) => ({
          value,
          label: t(value),
        }))}
        value={form}
        onChange={(kind) => {
          setForm(kind);
          setSaved(false);
        }}
      >
        <div className="space-y-5">
          <section className="card overflow-hidden" aria-label={t(form)}>
            <ol className="divide-y divide-slate-200">
              {SIGNUP_FIELDS[form]
                .filter((field) => field.key !== "name")
                .map((field) => (
                  <li
                    key={field.key}
                    className="flex flex-wrap items-center justify-between gap-3 px-5 py-4"
                  >
                    <div className="min-w-0">
                      <p className="font-medium">
                        {t(`labels.${field.label}`)}
                      </p>
                      <p className="muted mt-1 text-sm">
                        {t(field.locked ? "locked" : fields[form][field.key]!)}
                      </p>
                    </div>
                    {!field.locked && canEdit && (
                      <button
                        type="button"
                        className="btn-secondary min-h-11 lg:min-h-8 lg:py-0"
                        aria-label={t("configureField", {
                          field: t(`labels.${field.label}`),
                        })}
                        onClick={() => {
                          save.reset();
                          setReloadError(null);
                          setSaved(false);
                          setEdit({
                            field: field.key,
                            state: fields[form][field.key]!,
                          });
                        }}
                      >
                        {t("configure")}
                      </button>
                    )}
                  </li>
                ))}
            </ol>
          </section>
          {form === "tutee" && (
            <SignupContactSettings
              config={contactConfig}
              canEdit={canEdit}
              canApply={query.data.canApply}
              onReload={async () => {
                const result = await query.refetch();
                if (!result.isSuccess || !result.data) {
                  throw new Error(result.error?.message ?? t("loadFailed"));
                }
                return (
                  result.data.contactConfig ?? DEFAULT_TUTEE_CONTACT_CONFIG
                );
              }}
            />
          )}
        </div>
      </SectionTabs>
      {saved && (
        <StatusToast tone="success" announcement="status">
          {t("saved")}
        </StatusToast>
      )}
      <ProgramNameSettings />
      {edit && (
        <FieldDialog
          key={editGeneration}
          label={t(`labels.${edit.field}`)}
          initial={edit.state}
          pending={save.isPending || reloading}
          error={
            reloadError ??
            (save.error?.data?.approvalId
              ? undefined
              : save.error
                ? localizeError(save.error, allText("errorRecovery.generic"))
                : undefined)
          }
          approvalId={save.error?.data?.approvalId ?? undefined}
          canApply={query.data.canApply}
          onClose={() => setEdit(null)}
          onReload={async () => {
            if (save.isPending || reloading) return;
            setReloading(true);
            setReloadError(null);
            try {
              const result = await query.refetch();
              if (!result.isSuccess) {
                setReloadError(result.error?.message ?? t("loadFailed"));
                return;
              }
              setEdit({
                field: edit.field,
                state: result.data.fields[form][edit.field]!,
              });
              setEditGeneration((value) => value + 1);
              save.reset();
            } catch (error) {
              setReloadError(
                error instanceof Error ? error.message : t("loadFailed"),
              );
            } finally {
              setReloading(false);
            }
          }}
          onSave={(state) => {
            if (!canEdit || save.isPending || reloading) return;
            save.mutate({
              form,
              field: edit.field,
              state,
              expectedState: edit.state,
            });
          }}
        />
      )}
    </div>
  );
}

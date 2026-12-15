"use client";

import { useState } from "react";
import { useTranslations } from "next-intl";
import { api } from "~/trpc/react";
import {
  DEFAULT_TUTEE_CONTACT_METHODS,
  createCustomContactMethodId,
  isBuiltinContactMethodId,
  type ContactMethodOption,
  type TuteeContactConfig,
} from "~/lib/signup-contact-config";
import { Button } from "./ui/button";
import { InlineNotice } from "./ui/patterns";
import { StatusToast } from "./ui/top-toast";
import { QueuedApprovalNotice } from "./queued-approval-notice";
import { queuedApprovalId } from "~/lib/approval-outcome";

type DraftState = {
  methods: ContactMethodOption[];
  phoneSample: string;
  contactSample: string;
};

function toDraft(config: TuteeContactConfig): DraftState {
  return {
    methods: config.methods.map((method) => ({ ...method })),
    phoneSample: config.phoneSample,
    contactSample: config.contactSample,
  };
}

function sameDraft(a: DraftState, b: DraftState): boolean {
  if (
    a.phoneSample.trim() !== b.phoneSample.trim() ||
    a.contactSample.trim() !== b.contactSample.trim() ||
    a.methods.length !== b.methods.length
  ) {
    return false;
  }
  return a.methods.every((method, index) => {
    const other = b.methods[index];
    return (
      !!other &&
      method.id === other.id &&
      method.label.trim() === other.label.trim() &&
      method.requiresPhone === other.requiresPhone &&
      method.sample.trim() === other.sample.trim()
    );
  });
}

export function SignupContactSettings({
  config,
  canEdit,
  canApply,
  onReload,
}: {
  config: TuteeContactConfig;
  canEdit: boolean;
  canApply: boolean;
  onReload: () => Promise<TuteeContactConfig>;
}) {
  const t = useTranslations("signupFields");
  const signup = useTranslations("public.signup");
  const validation = useTranslations("formValidation");
  const utils = api.useUtils();
  const [draft, setDraft] = useState<DraftState>(() => toDraft(config));
  const [capturedVersion, setCapturedVersion] = useState(config.version);
  const [saved, setSaved] = useState(false);
  const [approvalId, setApprovalId] = useState<string | null>(null);
  const [error, setError] = useState<string | null>(null);
  const [reloading, setReloading] = useState(false);

  const serverDraft = toDraft(config);
  const isDirty = !sameDraft(draft, serverDraft);

  // Adopt clean server updates when there are no local unsaved edits.
  if (config.version !== capturedVersion && !isDirty) {
    setCapturedVersion(config.version);
    setDraft(toDraft(config));
  }

  const save = api.program.setSignupContactOptions.useMutation({
    onSuccess: async (result) => {
      setError(null);
      setApprovalId(null);
      setCapturedVersion(result.contactConfig.version);
      setDraft(toDraft(result.contactConfig));
      setSaved(true);
      await Promise.all([
        utils.program.signupFieldSettings.invalidate(),
        utils.tutee.signupOptions.invalidate(),
      ]);
    },
    onError: (mutationError) => {
      setSaved(false);
      const queued = queuedApprovalId(mutationError);
      if (queued) {
        setApprovalId(queued);
        setError(null);
      } else {
        setApprovalId(null);
        setError(mutationError.message);
      }
    },
  });

  const builtinLabel = (id: string) =>
    isBuiltinContactMethodId(id) ? signup(`contactMethods.${id}`) : "";

  const hasInvalidMethod = draft.methods.some(
    (method) => !isBuiltinContactMethodId(method.id) && !method.label.trim(),
  );
  const busy = save.isPending || reloading;

  const updateMethod = (index: number, patch: Partial<ContactMethodOption>) => {
    setSaved(false);
    setApprovalId(null);
    setError(null);
    setDraft((current) => ({
      ...current,
      methods: current.methods.map((entry, idx) =>
        idx === index ? { ...entry, ...patch } : entry,
      ),
    }));
  };

  const moveMethod = (index: number, delta: -1 | 1) => {
    const nextIndex = index + delta;
    if (nextIndex < 0 || nextIndex >= draft.methods.length) return;
    setSaved(false);
    setApprovalId(null);
    setError(null);
    setDraft((current) => {
      const next = [...current.methods];
      const [moved] = next.splice(index, 1);
      if (!moved) return current;
      next.splice(nextIndex, 0, moved);
      return { ...current, methods: next };
    });
  };

  const removeMethod = (index: number) => {
    if (draft.methods.length <= 1) return;
    setSaved(false);
    setApprovalId(null);
    setError(null);
    setDraft((current) => ({
      ...current,
      methods: current.methods.filter((_, idx) => idx !== index),
    }));
  };

  const addMethod = () => {
    if (draft.methods.length >= 12) return;
    setSaved(false);
    setApprovalId(null);
    setError(null);
    setDraft((current) => {
      const existingIds = current.methods.map((m) => m.id);
      const id = createCustomContactMethodId("custom", existingIds);
      return {
        ...current,
        methods: [
          ...current.methods,
          { id, label: "", requiresPhone: false, sample: "" },
        ],
      };
    });
  };

  const restoreDefaults = () => {
    setSaved(false);
    setApprovalId(null);
    setError(null);
    setDraft({
      methods: DEFAULT_TUTEE_CONTACT_METHODS.map((m) => ({ ...m })),
      phoneSample: "",
      contactSample: "",
    });
  };

  const handleReload = async () => {
    if (busy) return;
    setReloading(true);
    setError(null);
    try {
      const fresh = await onReload();
      setCapturedVersion(fresh.version);
      setDraft(toDraft(fresh));
      setApprovalId(null);
    } catch (reloadErr) {
      setError(
        reloadErr instanceof Error ? reloadErr.message : t("loadFailed"),
      );
    } finally {
      setReloading(false);
    }
  };

  const handleSave = () => {
    if (!canEdit || busy || hasInvalidMethod) return;
    setSaved(false);
    setError(null);
    setApprovalId(null);
    save.mutate({
      expectedVersion: capturedVersion,
      methods: draft.methods.map((method) => ({
        id: method.id,
        label: method.label.trim(),
        requiresPhone: method.requiresPhone,
        sample: method.sample.trim(),
      })),
      phoneSample: draft.phoneSample.trim(),
      contactSample: draft.contactSample.trim(),
    });
  };

  return (
    <section
      aria-labelledby="signup-contact-config-heading"
      className="card overflow-hidden"
    >
      <header className="space-y-1 px-5 pt-5 pb-4">
        <h2 id="signup-contact-config-heading" className="section-title">
          {t("contactOptions.title")}
        </h2>
        <p className="muted text-sm">{t("contactOptions.help")}</p>
      </header>

      {(error ?? approvalId) && (
        <div className="space-y-3 px-5 pb-4">
          {error && (
            <InlineNotice
              tone="error"
              announcement="alert"
              action={
                <Button
                  variant="secondary"
                  size="compact"
                  disabled={busy}
                  onClick={() => void handleReload()}
                >
                  {t("reload")}
                </Button>
              }
            >
              {error}
            </InlineNotice>
          )}
          {approvalId && <QueuedApprovalNotice approvalId={approvalId} />}
        </div>
      )}

      {saved && (
        <StatusToast
          tone="success"
          announcement="status"
          onDismiss={() => setSaved(false)}
        >
          {t("contactOptions.saved")}
        </StatusToast>
      )}

      {!canEdit ? (
        <div className="text-sm">
          <div className="grid gap-4 border-y border-slate-100 bg-slate-50/65 px-5 py-4 sm:grid-cols-[minmax(11rem,1fr)_minmax(0,1.75fr)]">
            <div className="min-w-0">
              <p className="text-xs font-medium text-slate-500">
                {t("contactOptions.phoneSampleLabel")}
              </p>
              <p className="mt-1 font-medium break-words text-slate-900">
                {config.phoneSample.trim()
                  ? config.phoneSample
                  : signup("placeholders.phone")}
              </p>
            </div>
            <div className="min-w-0">
              <p className="text-xs font-medium text-slate-500">
                {t("contactOptions.contactSampleLabel")}
              </p>
              <p className="mt-1 font-medium break-words text-slate-900">
                {config.contactSample.trim()
                  ? config.contactSample
                  : signup("placeholders.preferredContact")}
              </p>
            </div>
          </div>
          <ul className="divide-y divide-slate-200">
            {config.methods.map((method) => (
              <li
                key={method.id}
                className="flex flex-wrap items-center justify-between gap-2 px-5 py-3.5"
              >
                <div className="min-w-0">
                  <p className="font-medium break-words text-slate-900">
                    {method.label.trim()
                      ? method.label
                      : builtinLabel(method.id)
                        ? builtinLabel(method.id)
                        : method.id}
                  </p>
                  {method.sample && (
                    <p className="muted text-xs break-words">{method.sample}</p>
                  )}
                </div>
                {method.requiresPhone && (
                  <span className="badge-amber">
                    {t("contactOptions.requiresPhoneBadge")}
                  </span>
                )}
              </li>
            ))}
          </ul>
        </div>
      ) : (
        <fieldset disabled={busy} className="min-w-0">
          <div className="grid grid-cols-1 gap-4 border-y border-slate-100 bg-slate-50/65 px-5 py-4 sm:grid-cols-[minmax(11rem,1fr)_minmax(0,1.75fr)]">
            <label className="block space-y-1">
              <span className="label">
                {t("contactOptions.phoneSampleLabel")}
              </span>
              <input
                className="input min-h-11 lg:min-h-10"
                maxLength={80}
                placeholder={signup("placeholders.phone")}
                value={draft.phoneSample}
                onChange={(event) => {
                  setSaved(false);
                  setApprovalId(null);
                  setError(null);
                  setDraft((current) => ({
                    ...current,
                    phoneSample: event.target.value,
                  }));
                }}
              />
            </label>
            <label className="block space-y-1">
              <span className="label">
                {t("contactOptions.contactSampleLabel")}
              </span>
              <input
                className="input min-h-11 lg:min-h-10"
                maxLength={160}
                placeholder={signup("placeholders.preferredContact")}
                value={draft.contactSample}
                onChange={(event) => {
                  setSaved(false);
                  setApprovalId(null);
                  setError(null);
                  setDraft((current) => ({
                    ...current,
                    contactSample: event.target.value,
                  }));
                }}
              />
            </label>
            <p className="muted text-xs sm:col-span-2">
              {t("contactOptions.samplesHelp")}
            </p>
          </div>

          <div className="flex flex-wrap items-center justify-between gap-2 px-5 pt-5 pb-2">
            <h3 className="text-sm font-semibold text-slate-900">
              {t("contactOptions.methodsHeading")}
            </h3>
            <Button
              type="button"
              variant="secondary"
              size="compact"
              disabled={busy || draft.methods.length >= 12}
              onClick={addMethod}
            >
              {t("contactOptions.addMethod")}
            </Button>
          </div>

          <ol className="divide-y divide-slate-200">
            {draft.methods.map((method, index) => {
              const builtin = isBuiltinContactMethodId(method.id);
              const labelFallback = builtinLabel(method.id);
              const missingCustomLabel = !builtin && !method.label.trim();
              const rowDisplayName =
                method.label.trim() || labelFallback || `#${index + 1}`;
              const labelErrorId = `signup-contact-method-error-${method.id}`;
              return (
                <li key={method.id} className="space-y-2.5 px-5 py-4">
                  <div className="grid grid-cols-1 gap-3.5 sm:grid-cols-[minmax(11rem,1fr)_minmax(0,1.75fr)]">
                    <div className="min-w-0">
                      <label className="block space-y-1">
                        <span className="label">
                          {t("contactOptions.methodLabel")}
                        </span>
                        <input
                          className="input min-h-11 lg:min-h-10"
                          maxLength={60}
                          placeholder={
                            builtin
                              ? labelFallback
                              : t("contactOptions.methodLabelPlaceholder")
                          }
                          aria-invalid={missingCustomLabel ? true : undefined}
                          aria-describedby={
                            missingCustomLabel ? labelErrorId : undefined
                          }
                          value={method.label}
                          onChange={(event) =>
                            updateMethod(index, { label: event.target.value })
                          }
                        />
                      </label>
                      {missingCustomLabel && (
                        <p
                          id={labelErrorId}
                          className="mt-1 text-xs font-medium text-red-700"
                        >
                          {validation("enterName")}
                        </p>
                      )}
                    </div>
                    <label className="block space-y-1">
                      <span className="label">
                        {t("contactOptions.methodSample")}
                      </span>
                      <input
                        className="input min-h-11 lg:min-h-10"
                        maxLength={160}
                        placeholder={
                          draft.contactSample.trim()
                            ? draft.contactSample
                            : signup("placeholders.preferredContact")
                        }
                        value={method.sample}
                        onChange={(event) =>
                          updateMethod(index, { sample: event.target.value })
                        }
                      />
                    </label>
                  </div>
                  <div className="flex flex-wrap items-center justify-between gap-3">
                    <label className="inline-flex min-h-11 cursor-pointer items-center gap-2 text-sm text-slate-700 lg:min-h-8">
                      <input
                        type="checkbox"
                        className="accent-accent-600 h-4 w-4 rounded border-slate-300"
                        checked={method.requiresPhone}
                        onChange={(event) =>
                          updateMethod(index, {
                            requiresPhone: event.target.checked,
                          })
                        }
                      />
                      <span>{t("contactOptions.requiresPhone")}</span>
                    </label>
                    <div className="flex flex-wrap items-center gap-1.5">
                      <Button
                        type="button"
                        variant="secondary"
                        size="compact"
                        aria-label={`${t("contactOptions.moveUp")}: ${rowDisplayName}`}
                        disabled={busy || index === 0}
                        onClick={() => moveMethod(index, -1)}
                      >
                        {t("contactOptions.moveUp")}
                      </Button>
                      <Button
                        type="button"
                        variant="secondary"
                        size="compact"
                        aria-label={`${t("contactOptions.moveDown")}: ${rowDisplayName}`}
                        disabled={busy || index === draft.methods.length - 1}
                        onClick={() => moveMethod(index, 1)}
                      >
                        {t("contactOptions.moveDown")}
                      </Button>
                      <Button
                        type="button"
                        variant="danger"
                        size="compact"
                        aria-label={`${t("contactOptions.remove")}: ${rowDisplayName}`}
                        disabled={busy || draft.methods.length <= 1}
                        onClick={() => removeMethod(index)}
                      >
                        {t("contactOptions.remove")}
                      </Button>
                    </div>
                  </div>
                </li>
              );
            })}
          </ol>

          <div className="flex flex-wrap items-center gap-2 border-t border-slate-100 bg-slate-50/40 px-5 py-3.5">
            <Button
              type="button"
              variant="primary"
              disabled={busy || !isDirty || hasInvalidMethod}
              onClick={handleSave}
            >
              {save.isPending
                ? t("saving")
                : canApply
                  ? t("contactOptions.save")
                  : t("contactOptions.propose")}
            </Button>
            {isDirty && (
              <Button
                type="button"
                variant="secondary"
                disabled={busy}
                onClick={() => {
                  setSaved(false);
                  setError(null);
                  setApprovalId(null);
                  setDraft(toDraft(config));
                }}
              >
                {t("cancel")}
              </Button>
            )}
            <Button
              type="button"
              variant="ghost"
              className="sm:ml-auto"
              disabled={busy}
              onClick={restoreDefaults}
            >
              {t("contactOptions.restoreDefaults")}
            </Button>
          </div>
        </fieldset>
      )}
    </section>
  );
}

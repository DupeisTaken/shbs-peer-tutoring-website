"use client";

import { FieldRequirement } from "~/app/_components/field-requirement";
import { FieldError } from "~/app/_components/ui/form-validation";

import { Children, useEffect, useId, useRef, useState } from "react";
import { useTranslations } from "next-intl";

import { localeDirection } from "~/i18n/config";
import { Markdown } from "~/app/_components/markdown";
import { Modal } from "./ui/modal";
import { Button } from "./ui/button";

type Policy =
  | { title: string; body: string; locale?: string }
  | null
  | undefined;

/**
 * Agreement checkbox whose label links to the program policy. Clicking the policy name opens a
 * modal; the checkbox stays disabled until the reader scrolls to the end of the policy and closes
 * it via "Done". Used on the tutee and tutor signup forms. Falls back to an immediately-checkable
 * box if no policy document is configured.
 */
export function PolicyAgreement({
  messageKey,
  appTitle,
  policy,
  checked,
  onChange,
  invalid = false,
  errorId,
  errorMessage,
}: {
  /** i18n key of the agreement sentence; must contain a `<policy>…</policy>` tag. */
  messageKey: string;
  appTitle: string;
  policy: Policy;
  checked: boolean;
  onChange: (value: boolean) => void;
  invalid?: boolean;
  errorId?: string;
  errorMessage?: string;
}) {
  const t = useTranslations();
  const checkboxId = useId();
  const labelId = useId();
  const mustReadId = useId();
  const fallbackErrorId = useId();
  const resolvedErrorId = errorId ?? (errorMessage ? fallbackErrorId : undefined);
  const [open, setOpen] = useState(false);
  const [hasRead, setHasRead] = useState(checked);

  const requiresRead = !!policy?.body;
  const canCheck = hasRead || checked || !requiresRead;
  const unread = requiresRead && !hasRead && !checked;
  const describedBy =
    [unread ? mustReadId : null, invalid && resolvedErrorId ? resolvedErrorId : null]
      .filter(Boolean)
      .join(" ") || undefined;

  return (
    <div
      data-invalid={invalid ? "true" : undefined}
      className={`rounded-lg border p-4 transition-colors ${
        invalid
          ? "border-red-300 bg-red-50/25"
          : "border-slate-200 bg-slate-50/70"
      }`}
    >
      <div className="flex min-h-11 items-start gap-2.5 text-sm lg:min-h-0">
        <input
          id={checkboxId}
          type="checkbox"
          className="mt-1 shrink-0"
          checked={checked}
          disabled={!canCheck}
          aria-labelledby={labelId}
          aria-invalid={invalid || undefined}
          aria-describedby={describedBy}
          onChange={(e) => onChange(e.target.checked)}
        />
        <span id={labelId} className="text-slate-700">
          {Children.map(
            t.rich(messageKey, {
              appTitle,
              policy: (chunks) =>
                requiresRead ? (
                  <button
                    type="button"
                    className="link inline-flex min-h-11 items-center text-start lg:min-h-0"
                    onClick={() => setOpen(true)}
                  >
                    {chunks}
                  </button>
                ) : (
                  <label htmlFor={checkboxId} className="cursor-pointer">
                    {chunks}
                  </label>
                ),
            }),
            (child) =>
              typeof child === "string" ? (
                <label htmlFor={checkboxId} className="cursor-pointer">
                  {child}
                </label>
              ) : (
                child
              ),
          )}
          <FieldRequirement state="required" />
        </span>
      </div>
      {unread && (
        <p id={mustReadId} className="muted mt-2 text-xs">
          {t("public.policy.mustRead")}
        </p>
      )}
      {invalid && errorMessage && (
        <FieldError id={resolvedErrorId} className="mt-2">
          {errorMessage}
        </FieldError>
      )}
      {open && policy && (
        <PolicyModal
          title={policy.title}
          body={policy.body}
          locale={policy.locale}
          onClose={() => setOpen(false)}
          onRead={() => {
            setHasRead(true);
            setOpen(false);
          }}
        />
      )}
    </div>
  );
}

function PolicyModal({
  title,
  body,
  locale,
  onClose,
  onRead,
}: {
  title: string;
  body: string;
  locale?: string;
  onClose: () => void;
  onRead: () => void;
}) {
  const t = useTranslations();
  const promptId = useId();
  const scrollRef = useRef<HTMLDivElement>(null);
  const [atBottom, setAtBottom] = useState(false);

  useEffect(() => {
    const el = scrollRef.current;
    if (!el) return;
    // A policy short enough to fit without scrolling counts as read-to-end right away.
    const checkFits = () => {
      if (el.scrollHeight <= el.clientHeight + 4) setAtBottom(true);
    };
    checkFits();
    if (typeof ResizeObserver === "undefined") return;
    const observer = new ResizeObserver(checkFits);
    observer.observe(el);
    return () => observer.disconnect();
  }, []);

  const onScroll = () => {
    const el = scrollRef.current;
    if (el && el.scrollTop + el.clientHeight >= el.scrollHeight - 8)
      setAtBottom(true);
  };

  return (
    <Modal
      title={title}
      titleLang={locale}
      titleDir={locale ? localeDirection(locale) : undefined}
      onClose={onClose}
      wide
      footer={
        <>
          <span
            id={promptId}
            role="status"
            aria-live="polite"
            aria-atomic="true"
            className="muted me-auto text-xs"
          >
            {t(
              atBottom
                ? "public.policy.readPrompt"
                : "public.policy.scrollPrompt",
            )}
          </span>
          <Button onClick={onClose}>
            {t("public.policy.close")}
          </Button>
          <Button
            variant="primary"
            disabled={!atBottom}
            aria-describedby={!atBottom ? promptId : undefined}
            onClick={onRead}
          >
            {t("public.policy.done")}
          </Button>
        </>
      }
    >
      <div
        ref={scrollRef}
        data-dialog-autofocus
        onScroll={onScroll}
        tabIndex={0}
        role="region"
        aria-label={title}
        lang={locale}
        dir={locale ? localeDirection(locale) : undefined}
        className="focus-visible:ring-focus-ring max-h-[50dvh] overflow-y-auto overscroll-contain py-2 text-sm leading-relaxed text-slate-700 focus-visible:ring-2 focus-visible:ring-inset focus-visible:outline-hidden forced-colors:focus-visible:-outline-offset-2"
      >
        <Markdown>{body}</Markdown>
      </div>
    </Modal>
  );
}

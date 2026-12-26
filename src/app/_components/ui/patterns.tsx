import { useId, type ReactNode } from "react";

/** A field group declares the scope of the Save/Cancel row immediately following its fields. */
export function FormSection({
  id,
  title,
  description,
  children,
  actions,
  busy = false,
  disabled = false,
}: {
  id?: string;
  title: string;
  description?: string;
  children: ReactNode;
  actions?: ReactNode;
  busy?: boolean;
  /** A completed/read-only section is disabled without announcing ongoing work. */
  disabled?: boolean;
}) {
  return (
    <fieldset
      id={id}
      disabled={busy || disabled}
      aria-busy={busy}
      className="min-w-0 space-y-4 scroll-mt-24 focus:outline-hidden focus-visible:rounded-lg focus-visible:ring-2 focus-visible:ring-accent-500 focus-visible:ring-offset-4"
    >
      <legend
        tabIndex={id ? -1 : undefined}
        className={`section-title focus:outline-hidden focus-visible:rounded-lg focus-visible:ring-2 focus-visible:ring-accent-500 focus-visible:ring-offset-4 ${description ? "mb-1.5" : ""}`.trim()}
      >
        {title}
      </legend>
      {description && <p className="muted">{description}</p>}
      {children}
      {actions && <FormActions>{actions}</FormActions>}
    </fieldset>
  );
}

export function FormActions({ children }: { children: ReactNode }) {
  return (
    <div className="flex flex-wrap items-center gap-2 border-t border-slate-100 pt-4">
      {children}
    </div>
  );
}

/** Keep usable content and its draft mounted during background failures. Choose
 * announcements explicitly; domain errors that already own an alert need none here. */
export function InlineNotice({
  id,
  tone = "info",
  title,
  announcement,
  children,
  action,
}: {
  id?: string;
  tone?: "info" | "warning" | "success" | "error" | "accent";
  title?: string;
  announcement?: "alert" | "status";
  children: ReactNode;
  action?: ReactNode;
}) {
  const colors = {
    info: "border-slate-200 bg-slate-50 text-slate-700",
    warning: "border-amber-200 bg-amber-50 text-amber-900",
    // Keep semantic success distinct from the emerald runtime accent palette.
    success: "border-green-200 bg-green-50 text-green-900",
    error: "border-red-200 bg-red-50 text-red-800",
    accent: "border-accent-200 bg-accent-50 text-accent-900",
  };
  return (
    <div
      id={id}
      role={announcement}
      className={`min-w-0 rounded-lg border p-3 text-sm ${colors[tone]}`}
    >
      <div className="flex flex-wrap items-center justify-between gap-3">
        {/* A nonzero basis moves recovery below readable guidance before a long
            action can squeeze it. It still shrinks to fit a narrow notice alone. */}
        <div className="min-w-0 flex-[1_1_16rem] space-y-1.5 wrap-anywhere">
          {title ? <p className="mb-1 font-semibold">{title}</p> : null}
          {children}
        </div>
        {action && (
          <div className="flex max-w-full min-w-0 flex-wrap items-center gap-2 wrap-anywhere [&_a]:max-w-full [&_a]:text-balance [&_a]:whitespace-normal [&_button]:max-w-full [&_button]:text-balance [&_button]:whitespace-normal [&>*]:max-w-full">
            {action}
          </div>
        )}
      </div>
    </div>
  );
}

/** Layout only: selection, URL state, counts and reset rules remain feature-owned. */
export function FilterToolbar({
  label,
  children,
  summary,
  actions,
}: {
  label: string;
  children: ReactNode;
  summary?: ReactNode;
  actions?: ReactNode;
}) {
  return (
    <section aria-label={label} className="min-w-0 space-y-3">
      <div className="flex flex-wrap items-end gap-3">{children}</div>
      {(Boolean(summary) || Boolean(actions)) && (
        <div className="flex flex-wrap items-center justify-between gap-3">
          {summary && <div className="text-sm text-slate-600">{summary}</div>}
          {actions && (
            <div className="flex flex-wrap items-center gap-2">{actions}</div>
          )}
        </div>
      )}
    </section>
  );
}

/** The control decides save semantics: immediate binary switch, explicit tri-state
 * choices, or staged checkboxes within a form. This row supplies no persistence. */
export function SettingRow({
  label,
  description,
  control,
  feedback,
  stackOnMobile = false,
}: {
  label: string;
  description?: ReactNode;
  control: ReactNode;
  feedback?: ReactNode;
  /** Multiple controls need the full narrow row without squeezing its description. */
  stackOnMobile?: boolean;
}) {
  const descriptionId = useId();
  return (
    <div className="min-w-0 space-y-3">
      <div
        className={
          stackOnMobile
            ? "flex flex-col items-stretch justify-between gap-3 sm:flex-row sm:items-center sm:gap-4"
            : "flex flex-wrap items-center justify-between gap-4"
        }
      >
        <div className="min-w-0 flex-1">
          <p className="text-sm font-semibold">{label}</p>
          {description && (
            <div id={descriptionId} className="mt-1 text-sm text-slate-600">
              {description}
            </div>
          )}
        </div>
        <div
          role="group"
          aria-label={label}
          aria-describedby={description ? descriptionId : undefined}
          className="flex flex-wrap items-center gap-2"
        >
          {control}
        </div>
      </div>
      {feedback}
    </div>
  );
}

/** Presentation slots only. Tickets, immutable evidence, confirmation and authority
 * stay in the feature; opening this review never submits its proposed change. */
export function ChangeReview({
  title,
  evidence,
  consequences,
  acknowledgement,
  actions,
}: {
  title: string;
  evidence: ReactNode;
  consequences?: ReactNode;
  acknowledgement?: ReactNode;
  actions: ReactNode;
}) {
  return (
    <section aria-label={title} className="min-w-0 space-y-4">
      <h3 className="section-title">{title}</h3>
      {evidence}
      {consequences}
      {acknowledgement}
      <FormActions>{actions}</FormActions>
    </section>
  );
}

/** Distinguish pending work from denial and failure; an unavailable page must not spin forever. */
export function StatePanel({
  kind,
  title,
  as = "h2",
  children,
  action,
}: {
  kind: "loading" | "empty" | "error" | "denied";
  title: string;
  as?: "h1" | "h2" | "h3" | "h4" | "p";
  children?: ReactNode;
  action?: ReactNode;
}) {
  const Heading = as;
  return (
    <section
      role={kind === "error" ? "alert" : "status"}
      aria-busy={kind === "loading"}
      className={`rounded-lg border p-4 ${kind === "error" ? "border-red-200 bg-red-50" : "border-slate-200 bg-slate-50"}`}
    >
      <Heading className="text-sm font-semibold">{title}</Heading>
      {children && (
        <div className="mt-2 space-y-3 text-sm text-slate-600">{children}</div>
      )}
      {action && <div className="mt-3">{action}</div>}
    </section>
  );
}

/** Keep real comparison matrices intact, with a named, keyboard-scrollable local viewport. */
export function ScrollTable({
  label,
  hint,
  children,
}: {
  label: string;
  hint: string;
  children: ReactNode;
}) {
  return (
    <div className="min-w-0">
      <p className="muted mb-2 text-xs lg:hidden">{hint}</p>
      <div
        role="region"
        aria-label={label}
        tabIndex={0}
        className="focus-visible:ring-focus-ring max-w-full overflow-x-auto overscroll-x-contain rounded-lg focus-visible:ring-2 focus-visible:ring-inset focus-visible:outline-hidden forced-colors:focus-visible:-outline-offset-2"
      >
        {children}
      </div>
    </div>
  );
}

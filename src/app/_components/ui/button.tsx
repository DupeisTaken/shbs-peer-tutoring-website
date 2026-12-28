import type { ComponentProps } from "react";

type ButtonProps = ComponentProps<"button"> & {
  variant?: "primary" | "secondary" | "ghost" | "danger";
  size?: "standard" | "compact";
};

/** Size follows the action's context; visual emphasis never changes its hit area. */
export function Button({
  variant = "secondary",
  size = "standard",
  className = "",
  type = "button",
  ...props
}: ButtonProps) {
  return (
    <button
      type={type}
      className={`btn-${variant} ${size === "compact" ? "control-compact" : "control-standard"} ${className}`}
      {...props}
    />
  );
}

/** A persistent choice has a quieter treatment than the action which commits it. */
export function ChoiceButton({
  selected,
  size = "compact",
  className = "",
  ...props
}: ComponentProps<"button"> & {
  selected: boolean;
  size?: "standard" | "compact";
}) {
  return (
    <button
      type="button"
      aria-pressed={selected}
      className={`choice-control ${size === "standard" ? "control-standard px-3 py-2" : "control-compact"} ${className}`}
      {...props}
    />
  );
}

/** Artwork stays compact inside a full touch target. The caller supplies a translated name. */
export function Switch({
  checked,
  label,
  disabled,
  describedBy,
  onChange,
}: {
  checked: boolean;
  label: string;
  disabled?: boolean;
  describedBy?: string;
  onChange: (checked: boolean) => void;
}) {
  return (
    <button
      type="button"
      role="switch"
      aria-checked={checked}
      aria-label={label}
      aria-describedby={describedBy}
      disabled={disabled}
      onClick={() => onChange(!checked)}
      className="switch-control group"
    >
      <span
        aria-hidden="true"
        className={`relative inline-flex h-6 w-11 items-center rounded-full border border-transparent transition-colors motion-reduce:transition-none forced-colors:border-[ButtonText] ${checked ? "bg-accent-700 group-enabled:group-hover:bg-accent-800 forced-colors:bg-[Highlight]" : "bg-slate-300 group-enabled:group-hover:bg-slate-400/80"}`}
      >
        <span
          className={`h-4 w-4 rounded-full border border-transparent bg-white shadow-sm ring-1 ring-slate-900/5 transition-transform motion-reduce:transition-none forced-colors:border-[ButtonText] ${checked ? "translate-x-5.5 rtl:-translate-x-5.5 forced-colors:bg-[HighlightText]" : "translate-x-1 rtl:-translate-x-1 forced-colors:bg-[ButtonText]"}`}
        />
      </span>
    </button>
  );
}

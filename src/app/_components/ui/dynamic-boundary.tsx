"use client";

import {
  Component,
  createContext,
  createRef,
  Fragment,
  useContext,
  useMemo,
  useRef,
  type ErrorInfo,
  type ReactNode,
} from "react";
import { createPortal } from "react-dom";
import * as nextIntl from "next-intl";
import { Button } from "./button";

type Translator = {
  (key: string): string;
  has?: (key: string) => boolean;
};

type DynamicPortalConfig = {
  target: Element | null;
  requirePortal: boolean;
  onClose?: () => void;
};

const DEFAULT_PORTAL_CONFIG: DynamicPortalConfig = {
  target: null,
  requirePortal: false,
};

const DynamicLoadingTargetContext = createContext<DynamicPortalConfig>(
  DEFAULT_PORTAL_CONFIG,
);

// Per-`initialLoader` recovery registry so a failed `React.lazy` promise never
// poisons future mounts (unmount -> reopen), while already-mounted siblings
// retain their own `state.loader` identity and never remount.
const recoveredLoaders = new WeakMap<object, unknown>();
const failedLoaders = new WeakSet<object>();

function isWeakKey(value: unknown): value is object {
  return (
    (typeof value === "object" && value !== null) || typeof value === "function"
  );
}

function resolveInitialLoader<TComponent>(
  initialLoader: TComponent,
  createLoader?: () => TComponent,
): TComponent {
  if (!isWeakKey(initialLoader)) return initialLoader;
  const current = (recoveredLoaders.get(initialLoader) ??
    initialLoader) as TComponent;
  if (isWeakKey(current) && failedLoaders.has(current) && createLoader) {
    const fresh = createLoader();
    recoveredLoaders.set(initialLoader, fresh);
    return fresh;
  }
  return current;
}

/** Move focus to a focusable enclosing modal dialog, region, or disclosure
 * summary before a focused Retry button unmounts so focus never drops to body.
 * Scopes fallback targets inside an open `<dialog>` so focus never targets an
 * inert background element, and verifies focus actually landed on the candidate. */
function recoverFocusBeforeRetry(alertEl: HTMLElement | null): void {
  if (typeof document === "undefined" || !alertEl) return;
  const active = document.activeElement;
  if (!(active instanceof HTMLElement) || !alertEl.contains(active)) return;

  const dialog = alertEl.closest<HTMLElement>("dialog[open]");
  const region = alertEl.closest<HTMLElement>('[role="region"][tabindex]');
  const summary = alertEl
    .closest("details")
    ?.querySelector<HTMLElement>(":scope > summary");

  const withinModal = (el: HTMLElement | null | undefined): el is HTMLElement =>
    Boolean(el && (!dialog || dialog.contains(el)));

  const candidates: HTMLElement[] = [];
  if (dialog?.hasAttribute("tabindex")) candidates.push(dialog);
  if (withinModal(region)) candidates.push(region);
  if (withinModal(summary)) candidates.push(summary);
  if (dialog && !dialog.hasAttribute("tabindex")) candidates.push(dialog);

  for (const candidate of candidates) {
    candidate.focus();
    if (document.activeElement === candidate) return;
  }
}

function renderInDynamicTarget(
  node: ReactNode,
  { target, requirePortal }: DynamicPortalConfig,
): ReactNode {
  if (target) return createPortal(node, target);
  if (requirePortal) return null;
  return node;
}

function resolveKey(
  translator: Translator | null,
  namespace: string,
  key: string,
  fallback: string,
): string {
  if (!translator) return fallback;
  try {
    if (typeof translator.has === "function" && !translator.has(key)) {
      return fallback;
    }
    const value = translator(key);
    return value && value !== key && value !== `${namespace}.${key}`
      ? value
      : fallback;
  } catch {
    return fallback;
  }
}

function useSafeCommonTranslations(): Translator | null {
  try {
    if (typeof nextIntl.useTranslations !== "function") return null;
    return nextIntl.useTranslations("common") as Translator;
  } catch {
    return null;
  }
}

function useSafeUiPatternsTranslations(): Translator | null {
  try {
    if (typeof nextIntl.useTranslations !== "function") return null;
    return nextIntl.useTranslations("uiPatterns") as Translator;
  } catch {
    return null;
  }
}

export type DynamicLoadingStatusProps = {
  error?: Error | null;
  isLoading?: boolean;
  pastDelay?: boolean;
  timedOut?: boolean;
  retry?: (() => void) | null;
  onClose?: () => void;
  className?: string;
};

/** Local Suspense loading fallback (and loadable-runtime error recovery) for
 * `next/dynamic` boundaries so cold chunks never suspend to a route `loading.tsx`. */
export function DynamicLoadingStatus({
  error,
  retry,
  onClose,
  className = "muted text-sm",
}: DynamicLoadingStatusProps = {}) {
  const portalConfig = useContext(DynamicLoadingTargetContext);
  const alertRef = useRef<HTMLDivElement>(null);
  const common = useSafeCommonTranslations();
  const uiPatterns = useSafeUiPatternsTranslations();
  const loadingLabel = resolveKey(common, "common", "loading", "Loading...");
  const errorLabel = resolveKey(
    uiPatterns,
    "uiPatterns",
    "loadFailed",
    "Unable to load this section.",
  );
  const retryLabel = resolveKey(uiPatterns, "uiPatterns", "retry", "Retry");
  const closeLabel = resolveKey(common, "common", "close", "Close");
  const effectiveOnClose = onClose ?? portalConfig.onClose;

  const content = error ? (
    <div
      ref={alertRef}
      role="alert"
      className="rounded-lg border border-amber-200 bg-amber-50 p-3 text-sm text-amber-900"
    >
      <p>{errorLabel}</p>
      <div className="mt-2 flex flex-wrap gap-2">
        {retry && (
          <Button
            size="compact"
            onClick={() => {
              recoverFocusBeforeRetry(alertRef.current);
              retry();
            }}
          >
            {retryLabel}
          </Button>
        )}
        {effectiveOnClose && (
          <Button size="compact" variant="ghost" onClick={effectiveOnClose}>
            {closeLabel}
          </Button>
        )}
      </div>
    </div>
  ) : (
    <p role="status" className={className}>
      {loadingLabel}
    </p>
  );

  return renderInDynamicTarget(content, portalConfig);
}

type BoundaryProps<TComponent> = {
  initialLoader: TComponent;
  createLoader?: () => TComponent;
  render: (LoadedComponent: TComponent) => ReactNode;
  errorLabel: string;
  retryLabel: string;
  closeLabel: string;
  onClose?: () => void;
  portalConfig: DynamicPortalConfig;
};

type BoundaryState<TComponent> = {
  hasError: boolean;
  attempt: number;
  loader: TComponent;
  initialLoader: TComponent;
};

class ChunkErrorBoundary<TComponent> extends Component<
  BoundaryProps<TComponent>,
  BoundaryState<TComponent>
> {
  private alertRef = createRef<HTMLDivElement>();

  state: BoundaryState<TComponent> = {
    hasError: false,
    attempt: 0,
    loader: resolveInitialLoader(
      this.props.initialLoader,
      this.props.createLoader,
    ),
    initialLoader: this.props.initialLoader,
  };

  static getDerivedStateFromProps<TComponent>(
    nextProps: BoundaryProps<TComponent>,
    prevState: BoundaryState<TComponent>,
  ): Partial<BoundaryState<TComponent>> | null {
    if (nextProps.initialLoader !== prevState.initialLoader) {
      return {
        hasError: false,
        attempt: 0,
        loader: resolveInitialLoader(
          nextProps.initialLoader,
          nextProps.createLoader,
        ),
        initialLoader: nextProps.initialLoader,
      };
    }
    return null;
  }

  static getDerivedStateFromError(): Partial<BoundaryState<unknown>> {
    return { hasError: true };
  }

  componentDidCatch(_error: Error, _info: ErrorInfo) {
    // Contained locally so a transient dynamic chunk failure never replaces the page.
    if (isWeakKey(this.state.loader)) {
      failedLoaders.add(this.state.loader);
    }
  }

  private handleRetry = () => {
    recoverFocusBeforeRetry(this.alertRef.current);
    this.setState((prev) => {
      const nextLoader = this.props.createLoader
        ? this.props.createLoader()
        : prev.loader;
      if (isWeakKey(this.props.initialLoader) && this.props.createLoader) {
        recoveredLoaders.set(this.props.initialLoader, nextLoader);
      }
      return {
        hasError: false,
        attempt: prev.attempt + 1,
        loader: nextLoader,
      };
    });
  };

  render() {
    if (this.state.hasError) {
      return renderInDynamicTarget(
        <div
          ref={this.alertRef}
          role="alert"
          className="rounded-lg border border-amber-200 bg-amber-50 p-3 text-sm text-amber-900"
        >
          <p>{this.props.errorLabel}</p>
          <div className="mt-2 flex flex-wrap gap-2">
            <Button size="compact" onClick={this.handleRetry}>
              {this.props.retryLabel}
            </Button>
            {this.props.onClose && (
              <Button
                size="compact"
                variant="ghost"
                onClick={this.props.onClose}
              >
                {this.props.closeLabel}
              </Button>
            )}
          </div>
        </div>,
        this.props.portalConfig,
      );
    }
    return (
      <DynamicLoadingTargetContext.Provider value={this.props.portalConfig}>
        <Fragment key={this.state.attempt}>
          {this.props.render(this.state.loader)}
        </Fragment>
      </DynamicLoadingTargetContext.Provider>
    );
  }
}

/** Local error recovery wrapper for `next/dynamic` components.
 * Keeps `initialLoader` immutable and stores any retry replacement loader
 * per boundary instance so retrying one instance never remounts siblings. */
export function DynamicChunkBoundary<TComponent>({
  initialLoader,
  createLoader,
  render,
  onClose,
  portalTarget = null,
  requirePortal = false,
}: {
  initialLoader: TComponent;
  createLoader?: () => TComponent;
  render: (LoadedComponent: TComponent) => ReactNode;
  onClose?: () => void;
  portalTarget?: Element | null;
  requirePortal?: boolean;
}) {
  const common = useSafeCommonTranslations();
  const uiPatterns = useSafeUiPatternsTranslations();
  const errorLabel = resolveKey(
    uiPatterns,
    "uiPatterns",
    "loadFailed",
    "Unable to load this section.",
  );
  const retryLabel = resolveKey(uiPatterns, "uiPatterns", "retry", "Retry");
  const closeLabel = resolveKey(common, "common", "close", "Close");
  const portalConfig = useMemo<DynamicPortalConfig>(
    () => ({ target: portalTarget, requirePortal, onClose }),
    [portalTarget, requirePortal, onClose],
  );
  return (
    <ChunkErrorBoundary
      initialLoader={initialLoader}
      createLoader={createLoader}
      render={render}
      errorLabel={errorLabel}
      retryLabel={retryLabel}
      closeLabel={closeLabel}
      onClose={onClose}
      portalConfig={portalConfig}
    />
  );
}

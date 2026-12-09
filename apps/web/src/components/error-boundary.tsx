import React from "react";
import i18n from "@/i18n";

interface ErrorBoundaryProps {
  children: React.ReactNode;
  fallbackMessage?: string;
  onReset?: () => void;
  onError?: () => void;
  /** Identifies the failing surface in {@link PluginSurfaceBoundary}'s fallback. */
  surfaceLabel?: string;
}

interface ErrorBoundaryState {
  hasError: boolean;
  error?: Error;
  copied?: boolean;
}

const copyToClipboard = async (text: string): Promise<boolean> => {
  if (navigator.clipboard?.writeText) {
    try {
      await navigator.clipboard.writeText(text);
      return true;
    } catch {
      // Try document copying when clipboard permissions reject the write.
    }
  }
  const ta = document.createElement("textarea");
  ta.value = text;
  ta.style.position = "fixed";
  ta.style.opacity = "0";
  document.body.appendChild(ta);
  ta.select();
  try {
    return typeof document.execCommand === "function"
      ? document.execCommand("copy")
      : false;
  } catch {
    return false;
  } finally {
    document.body.removeChild(ta);
  }
};

abstract class BaseBoundary extends React.Component<
  ErrorBoundaryProps,
  ErrorBoundaryState
> {
  override state: ErrorBoundaryState = {
    hasError: false,
    error: undefined,
    copied: false,
  };
  private mounted = false;
  private copiedTimer: number | undefined;

  override componentDidMount(): void {
    this.mounted = true;
  }

  override componentWillUnmount(): void {
    this.mounted = false;
    if (this.copiedTimer !== undefined) {
      window.clearTimeout(this.copiedTimer);
      this.copiedTimer = undefined;
    }
  }

  static getDerivedStateFromError(error: Error): ErrorBoundaryState {
    return { hasError: true, error, copied: false };
  }

  override componentDidCatch(error: Error, info: React.ErrorInfo): void {
    // eslint-disable-next-line no-console
    console.error("[ErrorBoundary]", error, info.componentStack);
    this.props.onError?.();
  }

  protected handleReset = (): void => {
    if (this.copiedTimer !== undefined) {
      window.clearTimeout(this.copiedTimer);
      this.copiedTimer = undefined;
    }
    this.setState({ hasError: false, error: undefined, copied: false });
    this.props.onReset?.();
  };

  protected handleCopy = (): void => {
    const err = this.state.error;
    if (!err) return;
    const header = `${err.name}: ${err.message}`;
    const stack = err.stack ?? "(no stack)";
    const hasHeader =
      stack === header ||
      stack.startsWith(`${header}\n`) ||
      stack.startsWith(`${header}\r\n`);
    void copyToClipboard(hasHeader ? stack : `${header}\n\n${stack}`).then(
      (ok) => {
        if (!ok || !this.mounted) return;
        if (this.copiedTimer !== undefined) {
          window.clearTimeout(this.copiedTimer);
        }
        this.setState({ copied: true });
        this.copiedTimer = window.setTimeout(() => {
          this.copiedTimer = undefined;
          if (this.mounted) this.setState({ copied: false });
        }, 2000);
      },
    );
  };

  protected handleReload = (): void => {
    window.location.reload();
  };
}

/**
 * Boundary for a single plugin-driven surface (a right-panel spec, a plugin
 * message block, a `ui.render` block).
 *
 * Plugin UI specs are authored by third parties and are not gated by the
 * server-code approval flow; the server validates only the spec envelope, so
 * anything inside `view` reaches the catalog renderers unvalidated. Without a
 * boundary here a single bad prop unwinds to {@link AppErrorBoundary} and
 * replaces the whole game view — including a narrative that is still
 * streaming. Worse, the offending spec/data is persisted, so a reload crashes
 * again. Contain the blast radius to the one tile that failed.
 *
 * Caveat: React boundaries do not reset on prop change, so a panel that throws
 * on one turn's data stays in the fallback even after later data would render.
 * Recovery is the explicit "Try again" button, or switching right-panel tabs
 * (Radix unmounts inactive ones). Deliberate — auto-resetting on every data
 * change would re-throw in a loop for a persistently bad spec.
 */
export class PluginSurfaceBoundary extends BaseBoundary {
  override render() {
    if (!this.state.hasError) return this.props.children;
    const label = this.props.surfaceLabel;
    return (
      <div
        role="alert"
        className="border border-destructive/35 bg-destructive/10 px-3 py-2 text-xs text-destructive space-y-1"
      >
        <p className="leading-relaxed wrap-break-word">
          {label
            ? i18n.t("error.boundary.pluginSurfaceNamed", {
                label,
                defaultValue: "This panel from “{{label}}” failed to render.",
              })
            : i18n.t("error.boundary.pluginSurface", {
                defaultValue: "This plugin panel failed to render.",
              })}
        </p>
        <div className="flex flex-wrap items-center gap-2">
          <button
            type="button"
            onClick={this.handleReset}
            className="inline-flex min-h-6 items-center rounded-xs underline underline-offset-2 hover:no-underline focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-ring"
          >
            {i18n.t("error.boundary.tryAgain", { defaultValue: "Try again" })}
          </button>
          <button
            type="button"
            onClick={this.handleCopy}
            className="inline-flex min-h-6 items-center rounded-xs underline underline-offset-2 hover:no-underline focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-ring"
          >
            {i18n.t("error.boundary.copyError", { defaultValue: "Copy error" })}
          </button>
          {this.state.copied && (
            <span role="status" className="text-xs text-muted-foreground">
              {i18n.t("error.boundary.copied")}
            </span>
          )}
        </div>
      </div>
    );
  }
}

/**
 * Full-page boundary for the app root. Prevents a single failing subtree
 * from whiting out the entire app.
 */
export class AppErrorBoundary extends BaseBoundary {
  override render() {
    if (this.state.hasError) {
      const err = this.state.error;
      return (
        <div
          role="alert"
          className="flex min-h-full w-full overflow-y-auto bg-background p-6 text-foreground"
        >
          <div className="my-auto mx-auto max-w-lg w-full border border-border p-8 space-y-6">
            <div className="space-y-2">
              <div className="text-[11px] font-mono uppercase tracking-widest text-destructive">
                {i18n.t("error.boundary.unexpectedError", {
                  defaultValue: "Unexpected error",
                })}
              </div>
              <h1 className="text-xl ui-title">
                {i18n.t("error.boundary.appTitle", {
                  defaultValue: "Something broke while rendering this view.",
                })}
              </h1>
              <p className="text-sm text-muted-foreground">
                {i18n.t("error.boundary.appDescription", {
                  defaultValue:
                    "Try the actions below. If the problem persists, copy the error and open an issue.",
                })}
              </p>
            </div>
            {err && (
              <pre className="text-[11px] font-mono bg-muted/40 border border-border p-3 max-h-40 overflow-auto">
                {err.name}: {err.message}
              </pre>
            )}
            <div className="flex flex-wrap items-center gap-2">
              <button
                type="button"
                onClick={this.handleReset}
                className="rounded-(--radius-control) border border-primary bg-primary px-3 py-2 text-xs uppercase tracking-widest text-primary-foreground hover:bg-primary/90 focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-ring focus-visible:ring-offset-2"
              >
                {i18n.t("error.boundary.tryAgain", {
                  defaultValue: "Try again",
                })}
              </button>
              <button
                type="button"
                onClick={this.handleReload}
                className="rounded-(--radius-control) border border-border px-3 py-2 text-xs uppercase tracking-widest hover:bg-muted focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-ring focus-visible:ring-offset-2"
              >
                {i18n.t("error.boundary.reloadApp", {
                  defaultValue: "Reload app",
                })}
              </button>
              <button
                type="button"
                onClick={this.handleCopy}
                className="rounded-(--radius-control) border border-border px-3 py-2 text-xs uppercase tracking-widest hover:bg-muted focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-ring focus-visible:ring-offset-2"
              >
                {i18n.t("error.boundary.copyError", {
                  defaultValue: "Copy error",
                })}
              </button>
              {this.state.copied && (
                <span role="status" className="text-xs text-muted-foreground">
                  {i18n.t("error.boundary.copied")}
                </span>
              )}
            </div>
          </div>
        </div>
      );
    }
    return this.props.children;
  }
}

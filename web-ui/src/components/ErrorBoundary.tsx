import { AlertTriangle, RefreshCw, RotateCcw, X } from "lucide-react";
import { Component, useEffect, useRef, type ErrorInfo, type ReactNode } from "react";
import { Button } from "@/components/ui/button.tsx";
import { FocusRestorer, OverlayTracker } from "@/state/overlays.tsx";

type Props = {
  title: string;
  resetLabel: string;
  refreshLabel?: string;
  closeLabel?: string;
  overlay?: boolean;
  onReset?: () => void;
  onAutoReset?: (failedKey: string | number | undefined) => void;
  onRefresh?: () => void;
  onClose?: () => void;
  children: ReactNode;
  resetKey?: string | number;
};

type State = { error: Error | null };

function OverlayFallback({
  onClose,
  children,
}: {
  onClose?: () => void;
  children: ReactNode;
}) {
  const containerRef = useRef<HTMLDivElement | null>(null);
  useEffect(() => {
    containerRef.current?.querySelector<HTMLElement>("button")?.focus({ preventScroll: true });
  }, []);
  useEffect(() => {
    if (!onClose) return;
    const onKeyDown = (event: KeyboardEvent) => {
      if (event.key === "Escape") {
        event.preventDefault();
        onClose();
      }
    };
    window.addEventListener("keydown", onKeyDown);
    return () => window.removeEventListener("keydown", onKeyDown);
  }, [onClose]);

  return (
    <div
      ref={containerRef}
      data-slot="error-overlay"
      className="fixed inset-0 z-[var(--z-dialog)] flex items-center justify-center bg-[var(--scrim)] p-4 backdrop-blur-[2px]"
      onClick={(e) => {
        if (e.target === e.currentTarget) onClose?.();
      }}
    >
      <OverlayTracker />
      <FocusRestorer />
      {children}
    </div>
  );
}

/** Isolates unexpected render or lazy-chunk failures per feature view with localized retry, refresh, and dismiss controls. */
export class ErrorBoundary extends Component<Props, State> {
  override state: State = { error: null };

  static getDerivedStateFromError(error: Error): State {
    return { error };
  }

  override componentDidUpdate(prevProps: Props): void {
    if (this.state.error && prevProps.resetKey !== this.props.resetKey) {
      this.props.onAutoReset?.(prevProps.resetKey);
      this.setState({ error: null });
    }
  }

  override componentWillUnmount(): void {
    if (this.state.error) {
      this.props.onAutoReset?.(this.props.resetKey);
    }
  }

  override componentDidCatch(_error: Error, _info: ErrorInfo): void {
    // Error is rendered in localized fallback UI below.
  }

  private handleReset = (): void => {
    this.props.onReset?.();
    this.setState({ error: null });
  };

  override render() {
    if (!this.state.error) return this.props.children;
    const card = (
      <div
        role="alert"
        aria-live="assertive"
        className={
          this.props.overlay
            ? "flex w-[min(92vw,28rem)] flex-col items-center justify-center gap-3 rounded-lg border border-destructive/40 bg-popover p-6 text-center text-popover-foreground shadow-[var(--shadow-lg)]"
            : "m-4 flex flex-col items-center justify-center gap-3 rounded-lg border border-destructive/40 bg-card p-6 text-center shadow-[var(--shadow-sm)]"
        }
      >
        <AlertTriangle className="size-6 text-destructive" aria-hidden="true" />
        <p className="text-sm font-semibold text-foreground">{this.props.title}</p>
        <p className="max-w-md text-xs text-muted-foreground">{this.state.error.message}</p>
        <div className="flex flex-wrap items-center justify-center gap-2">
          <Button variant="secondary" size="sm" onClick={this.handleReset}>
            <RotateCcw aria-hidden="true" />
            {this.props.resetLabel}
          </Button>
          {this.props.onRefresh && this.props.refreshLabel ? (
            <Button variant="ghost" size="sm" onClick={this.props.onRefresh}>
              <RefreshCw aria-hidden="true" />
              {this.props.refreshLabel}
            </Button>
          ) : null}
          {this.props.onClose && this.props.closeLabel ? (
            <Button variant="outline" size="sm" onClick={this.props.onClose}>
              <X aria-hidden="true" />
              {this.props.closeLabel}
            </Button>
          ) : null}
        </div>
      </div>
    );
    return this.props.overlay ? <OverlayFallback onClose={this.props.onClose}>{card}</OverlayFallback> : card;
  }
}

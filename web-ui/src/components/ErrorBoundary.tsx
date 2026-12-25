import { AlertTriangle, RefreshCw, RotateCcw, X } from "lucide-react";
import { Component, type ErrorInfo, type ReactNode } from "react";
import { Button } from "@/components/ui/button.tsx";
import { Dialog, DialogContent, DialogDescription, DialogTitle } from "@/components/ui/dialog.tsx";

type Props = {
  title: string;
  description?: string;
  detailsLabel?: string;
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

/** Isolates unexpected render or lazy-chunk failures per feature view with localized retry, refresh, and focus-trapped overlay dismissal. */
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

    const techMessage = this.state.error.message.trim();
    const details = techMessage ? (
      <details className="w-full max-w-md text-start text-xs text-muted-foreground">
        <summary className="cursor-pointer select-none text-center hover:text-foreground">
          {this.props.detailsLabel ?? this.props.title}
        </summary>
        <p className="mt-1.5 break-words rounded-sm border border-border bg-secondary/50 px-2.5 py-2 font-mono text-[11px] text-muted-foreground">
          {techMessage}
        </p>
      </details>
    ) : null;

    const actions = (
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
    );

    if (this.props.overlay) {
      return (
        <Dialog
          open
          onOpenChange={(next) => {
            if (!next) this.props.onClose?.();
          }}
        >
          <DialogContent
            data-slot="error-overlay"
            showClose={false}
            closeLabel={this.props.closeLabel ?? ""}
            className="w-[min(92vw,28rem)] border-destructive/40 p-6"
          >
            <div role="alert" aria-live="assertive" className="flex flex-col items-center justify-center gap-3 text-center">
              <AlertTriangle className="size-6 text-destructive" aria-hidden="true" />
              <DialogTitle className="text-sm font-semibold text-foreground">{this.props.title}</DialogTitle>
              {this.props.description ? (
                <DialogDescription className="max-w-md text-xs text-muted-foreground">
                  {this.props.description}
                </DialogDescription>
              ) : (
                <DialogDescription className="sr-only">{this.props.title}</DialogDescription>
              )}
              {details}
              {actions}
            </div>
          </DialogContent>
        </Dialog>
      );
    }

    return (
      <div
        role="alert"
        aria-live="assertive"
        className="m-4 flex flex-col items-center justify-center gap-3 rounded-lg border border-destructive/40 bg-card p-6 text-center shadow-[var(--shadow-sm)]"
      >
        <AlertTriangle className="size-6 text-destructive" aria-hidden="true" />
        <p className="text-sm font-semibold text-foreground">{this.props.title}</p>
        {this.props.description ? (
          <p className="max-w-md text-xs text-muted-foreground">{this.props.description}</p>
        ) : null}
        {details}
        {actions}
      </div>
    );
  }
}

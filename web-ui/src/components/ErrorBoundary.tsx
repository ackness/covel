import { AlertTriangle, RefreshCw, RotateCcw } from "lucide-react";
import { Component, type ErrorInfo, type ReactNode } from "react";
import { Button } from "@/components/ui/button.tsx";

type Props = {
  title: string;
  resetLabel: string;
  refreshLabel?: string;
  onReset?: () => void;
  onRefresh?: () => void;
  children: ReactNode;
  resetKey?: string | number;
};

type State = { error: Error | null };

/** Isolates unexpected render or lazy-chunk failures per feature view with localized retry & explicit refresh controls. */
export class ErrorBoundary extends Component<Props, State> {
  override state: State = { error: null };

  static getDerivedStateFromError(error: Error): State {
    return { error };
  }

  override componentDidUpdate(prevProps: Props): void {
    if (this.state.error && prevProps.resetKey !== this.props.resetKey) {
      this.setState({ error: null });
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
    return (
      <div
        role="alert"
        aria-live="assertive"
        className="m-4 flex flex-col items-center justify-center gap-3 rounded-lg border border-destructive/40 bg-card p-6 text-center shadow-[var(--shadow-sm)]"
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
        </div>
      </div>
    );
  }
}

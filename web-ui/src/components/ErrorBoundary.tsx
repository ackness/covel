import { AlertTriangle, RotateCcw } from "lucide-react";
import { Component, type ErrorInfo, type ReactNode } from "react";
import { Button } from "@/components/ui/button.tsx";

type Props = {
  title: string;
  resetLabel: string;
  children: ReactNode;
  resetKey?: string | number;
};

type State = { error: Error | null };

/** Isolates unexpected render failures per feature view with a localized recovery control. */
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
        <Button variant="secondary" size="sm" onClick={() => this.setState({ error: null })}>
          <RotateCcw aria-hidden="true" />
          {this.props.resetLabel}
        </Button>
      </div>
    );
  }
}

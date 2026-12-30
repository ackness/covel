import { AlertDialog } from "radix-ui";
import { createContext, useCallback, useContext, useMemo, useRef, useState, type ReactNode } from "react";
import { Alert } from "@/components/ui/alert.tsx";
import { Button } from "@/components/ui/button.tsx";
import { cn } from "@/lib/utils";
import { FocusRestorer, guardCloseAutoFocus, OverlayTracker } from "@/state/overlays.tsx";

export type ConfirmOptions = {
  title: string;
  description?: ReactNode;
  confirmLabel: string;
  cancelLabel: string;
  variant?: "primary" | "destructive";
  extraAction?: ReactNode;
  /** Optional async handler; returning an error string keeps the dialog open with inline alert for retry. */
  onConfirm?: () => Promise<string | void> | string | void;
};

type ConfirmApi = {
  confirm: (options: ConfirmOptions) => Promise<boolean>;
};

const ConfirmContext = createContext<ConfirmApi | null>(null);

/** Tier 3 notification: Radix AlertDialog for destructive or irreversible confirmations. */
export function ConfirmDialog({
  open,
  options,
  busy,
  error,
  onCancel,
  onConfirm,
}: {
  open: boolean;
  options: ConfirmOptions | null;
  busy: boolean;
  error: string;
  onCancel: () => void;
  onConfirm: () => void;
}) {
  if (!options) return null;
  return (
    <AlertDialog.Root open={open} onOpenChange={(next) => { if (!next && !busy) onCancel(); }}>
      <AlertDialog.Portal>
        <OverlayTracker />
        <FocusRestorer />
        <AlertDialog.Overlay data-slot="confirm-overlay" className="covel-overlay fixed inset-0 z-[var(--z-confirm)] bg-[var(--scrim)] backdrop-blur-[2px]" />
        <AlertDialog.Content
          data-slot="confirm-dialog"
          onCloseAutoFocus={(e) => guardCloseAutoFocus(e)}
          className={cn(
            "covel-dialog fixed left-1/2 top-1/2 z-[var(--z-confirm)] flex max-h-[90dvh] w-[min(92vw,28rem)] overflow-y-auto -translate-x-1/2 -translate-y-1/2 flex-col gap-3 rounded-lg bg-popover p-5 text-popover-foreground shadow-[var(--shadow-lg)]",
          )}
        >
          <div className="space-y-1.5">
            <AlertDialog.Title className="wrap-anywhere text-base font-semibold tracking-tight text-foreground">
              {options.title}
            </AlertDialog.Title>
            {options.description ? (
              <AlertDialog.Description className="text-sm leading-relaxed text-muted-foreground">
                {options.description}
              </AlertDialog.Description>
            ) : null}
          </div>
          {error ? <Alert variant="destructive">{error}</Alert> : null}
          <div className="flex flex-wrap items-center justify-end gap-2 pt-1">
            {options.extraAction}
            <Button variant="secondary" disabled={busy} onClick={onCancel}>
              {options.cancelLabel}
            </Button>
            <Button variant={options.variant ?? "destructive"} loading={busy} onClick={onConfirm}>
              {options.confirmLabel}
            </Button>
          </div>
        </AlertDialog.Content>
      </AlertDialog.Portal>
    </AlertDialog.Root>
  );
}

export function ConfirmProvider({ children }: { children: ReactNode }) {
  const [options, setOptions] = useState<ConfirmOptions | null>(null);
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState("");
  const busyRef = useRef(false);
  const resolver = useRef<((confirmed: boolean) => void) | null>(null);

  const settle = useCallback((confirmed: boolean) => {
    busyRef.current = false;
    const done = resolver.current;
    resolver.current = null;
    setOptions(null);
    setBusy(false);
    setError("");
    done?.(confirmed);
  }, []);

  const confirm = useCallback((next: ConfirmOptions) => {
    if (busyRef.current) return Promise.resolve(false);
    resolver.current?.(false);
    setOptions(next);
    setBusy(false);
    setError("");
    return new Promise<boolean>((resolve) => { resolver.current = resolve; });
  }, []);

  const handleConfirm = useCallback(async () => {
    if (!options || busyRef.current) return;
    if (!options.onConfirm) return settle(true);
    busyRef.current = true;
    setBusy(true);
    setError("");
    try {
      const err = await options.onConfirm();
      if (typeof err === "string" && err) {
        busyRef.current = false;
        setError(err);
        setBusy(false);
        return;
      }
      settle(true);
    } catch (e) {
      busyRef.current = false;
      setError(e instanceof Error ? e.message : String(e));
      setBusy(false);
    }
  }, [options, settle]);

  const api = useMemo(() => ({ confirm }), [confirm]);
  return (
    <ConfirmContext.Provider value={api}>
      {children}
      <ConfirmDialog
        open={options !== null}
        options={options}
        busy={busy}
        error={error}
        onCancel={() => { if (!busyRef.current) settle(false); }}
        onConfirm={() => void handleConfirm()}
      />
    </ConfirmContext.Provider>
  );
}

export function useConfirm(): ConfirmApi {
  const ctx = useContext(ConfirmContext);
  if (!ctx) throw new Error("useConfirm must be used within ConfirmProvider");
  return ctx;
}

import { cva, type VariantProps } from "class-variance-authority";
import { AlertCircle, AlertTriangle, CheckCircle2, Info, X } from "lucide-react";
import { cn } from "@/lib/utils";

export type ToastVariant = "default" | "success" | "warning" | "destructive";

export type ToastItem = {
  id: string;
  title: string;
  description?: string;
  variant?: ToastVariant;
  durationMs?: number;
  closing?: boolean;
};

const toastVariants = cva(
  "covel-toast pointer-events-auto flex w-full items-start gap-2.5 rounded-md border bg-popover px-3.5 py-2.5 text-sm text-popover-foreground shadow-[var(--shadow-md)]",
  {
    variants: {
      variant: {
        default: "border-border [&_svg.toast-icon]:text-info",
        success: "border-success/40 [&_svg.toast-icon]:text-success",
        warning: "border-warning/40 [&_svg.toast-icon]:text-warning",
        destructive: "border-destructive/45 [&_svg.toast-icon]:text-destructive",
      },
    },
    defaultVariants: {
      variant: "default",
    },
  },
);

const ICONS = {
  default: Info,
  success: CheckCircle2,
  warning: AlertTriangle,
  destructive: AlertCircle,
} as const;

export function ToastViewport({
  items,
  onDismiss,
  onPause,
  onResume,
  closeLabel,
}: {
  items: readonly ToastItem[];
  onDismiss: (id: string) => void;
  onPause?: (id: string, kind: "hovered" | "focused") => void;
  onResume?: (id: string, kind: "hovered" | "focused") => void;
  closeLabel: string;
}) {
  if (items.length === 0) return null;
  return (
    <div
      data-slot="toast-viewport"
      aria-live="polite"
      className="pointer-events-none fixed bottom-[calc(4.5rem+env(safe-area-inset-bottom))] end-4 z-[var(--z-toast)] flex w-[min(22rem,calc(100vw-2rem))] flex-col gap-2 sm:bottom-4"
    >
      {items.map((item) => {
        const variant = item.variant ?? "default";
        const Icon = ICONS[variant];
        return (
          <div
            key={item.id}
            data-slot="toast"
            data-state={item.closing ? "closing" : "open"}
            role={variant === "destructive" ? "alert" : "status"}
            onMouseEnter={() => onPause?.(item.id, "hovered")}
            onMouseLeave={() => onResume?.(item.id, "hovered")}
            onFocus={() => onPause?.(item.id, "focused")}
            onBlur={(event) => {
              if (!event.currentTarget.contains(event.relatedTarget as Node | null)) {
                onResume?.(item.id, "focused");
              }
            }}
            className={cn(toastVariants({ variant: variant as VariantProps<typeof toastVariants>["variant"] }))}
          >
            <Icon className="toast-icon mt-0.5 size-4 shrink-0" aria-hidden="true" />
            <div className="min-w-0 flex-1">
              <p className="text-sm font-medium leading-snug">{item.title}</p>
              {item.description ? <p className="mt-0.5 text-xs text-muted-foreground">{item.description}</p> : null}
            </div>
            <button
              type="button"
              aria-label={closeLabel}
              onClick={() => onDismiss(item.id)}
              className="inline-flex size-6 shrink-0 cursor-pointer items-center justify-center rounded-sm text-muted-foreground transition-colors hover:bg-accent hover:text-foreground"
            >
              <X className="size-3.5" aria-hidden="true" />
            </button>
          </div>
        );
      })}
    </div>
  );
}

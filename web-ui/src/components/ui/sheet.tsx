import { cva, type VariantProps } from "class-variance-authority";
import { X } from "lucide-react";
import { Dialog as DialogPrimitive } from "radix-ui";
import { useEffect, useRef, type ComponentProps } from "react";
import { cn } from "@/lib/utils";
import { OverlayTracker } from "@/state/overlays.tsx";

/** Captures active focus before Radix FocusScope runs and restores it if closing drops focus to BODY. */
function FocusRestorer(): null {
  const openerRef = useRef<HTMLElement | null | undefined>(undefined);
  const mountedRef = useRef(false);
  if (openerRef.current === undefined && typeof document !== "undefined") {
    const active = document.activeElement;
    openerRef.current = active instanceof HTMLElement && active !== document.body ? active : null;
  }
  useEffect(() => {
    mountedRef.current = true;
    const opener = openerRef.current;
    return () => {
      mountedRef.current = false;
      if (!opener) return;
      const restore = () => {
        if (mountedRef.current) return;
        const active = document.activeElement;
        if ((!active || active === document.body) && opener.isConnected) {
          opener.focus({ preventScroll: true });
        }
      };
      queueMicrotask(restore);
      requestAnimationFrame(restore);
    };
  }, []);
  return null;
}

export function Sheet({ ...props }: ComponentProps<typeof DialogPrimitive.Root>) {
  return <DialogPrimitive.Root data-slot="sheet" {...props} />;
}

export function SheetTrigger({ ...props }: ComponentProps<typeof DialogPrimitive.Trigger>) {
  return <DialogPrimitive.Trigger data-slot="sheet-trigger" {...props} />;
}

export function SheetClose({ ...props }: ComponentProps<typeof DialogPrimitive.Close>) {
  return <DialogPrimitive.Close data-slot="sheet-close" {...props} />;
}

export const SheetPortal = DialogPrimitive.Portal;

export function SheetOverlay({ className, ...props }: ComponentProps<typeof DialogPrimitive.Overlay>) {
  return (
    <DialogPrimitive.Overlay
      data-slot="sheet-overlay"
      className={cn("covel-overlay fixed inset-0 z-[var(--z-sheet)] bg-[var(--scrim)] backdrop-blur-[2px]", className)}
      {...props}
    />
  );
}

const sheetVariants = cva(
  "fixed z-[var(--z-sheet)] flex flex-col bg-popover text-popover-foreground shadow-[var(--shadow-lg)]",
  {
    variants: {
      side: {
        right: "covel-sheet-right inset-y-0 end-0 h-full w-[min(92vw,26rem)] border-s border-border",
        left: "covel-sheet-left inset-y-0 start-0 h-full w-[min(92vw,26rem)] border-e border-border",
        bottom: "covel-sheet-bottom inset-x-0 bottom-0 max-h-[85dvh] rounded-t-lg border-t border-border pb-[env(safe-area-inset-bottom)]",
        top: "inset-x-0 top-0 max-h-[85dvh] rounded-b-lg border-b border-border",
      },
    },
    defaultVariants: {
      side: "right",
    },
  },
);

export function SheetContent({
  side = "right",
  className,
  children,
  closeLabel,
  ...props
}: ComponentProps<typeof DialogPrimitive.Content> & VariantProps<typeof sheetVariants> & { closeLabel: string }) {
  return (
    <SheetPortal>
      <OverlayTracker />
      <FocusRestorer />
      <SheetOverlay />
      <DialogPrimitive.Content data-slot="sheet-content" className={cn(sheetVariants({ side }), className)} {...props}>
        {children}
        <DialogPrimitive.Close
          data-slot="sheet-close"
          aria-label={closeLabel}
          className="absolute end-3 top-3 inline-flex size-8 cursor-pointer items-center justify-center rounded-sm text-muted-foreground transition-colors hover:bg-accent hover:text-foreground"
        >
          <X className="size-4" aria-hidden="true" />
        </DialogPrimitive.Close>
      </DialogPrimitive.Content>
    </SheetPortal>
  );
}

export function SheetHeader({ className, ...props }: ComponentProps<"div">) {
  return <div data-slot="sheet-header" className={cn("flex flex-col gap-1 border-b border-border px-4 py-3.5 pe-12", className)} {...props} />;
}

export function SheetFooter({ className, ...props }: ComponentProps<"div">) {
  return <div data-slot="sheet-footer" className={cn("flex flex-wrap items-center justify-end gap-2 border-t border-border px-4 py-3", className)} {...props} />;
}

export function SheetTitle({ className, ...props }: ComponentProps<typeof DialogPrimitive.Title>) {
  return <DialogPrimitive.Title data-slot="sheet-title" className={cn("text-sm font-semibold tracking-tight text-foreground", className)} {...props} />;
}

export function SheetDescription({ className, ...props }: ComponentProps<typeof DialogPrimitive.Description>) {
  return <DialogPrimitive.Description data-slot="sheet-description" className={cn("text-xs text-muted-foreground", className)} {...props} />;
}

import * as React from "react";
import * as DialogPrimitive from "@radix-ui/react-dialog";
import { X } from "lucide-react";
import { useTranslation } from "react-i18next";
import { cn } from "@/lib/utils";

const Dialog = DialogPrimitive.Root;
const DialogPortal = DialogPrimitive.Portal;
const DialogClose = DialogPrimitive.Close;

/** Controlled dialogs opened outside a Radix Trigger own their return target. */
export function useDialogFocusReturn() {
  const opener = React.useRef<HTMLElement | null>(null);
  return {
    remember() {
      const focused = document.activeElement;
      if (focused instanceof HTMLElement && focused !== document.body) {
        opener.current = focused;
      }
    },
    restore(event: Event, fallbacks: Iterable<HTMLElement> = []) {
      // Radix defers unmount focus. A replacement dialog may already own it.
      if (document.activeElement !== document.body) {
        event.preventDefault();
        return;
      }
      const original = opener.current;
      opener.current = null;
      for (const target of [original, ...fallbacks]) {
        if (
          !target?.isConnected ||
          target.closest('[inert], [aria-hidden="true"]')
        )
          continue;
        // A responsive layout can hide a connected trigger while open.
        target.focus({ preventScroll: true });
        if (document.activeElement === target) {
          event.preventDefault();
          return;
        }
      }
    },
  };
}

function DialogOverlay({
  className,
  ...props
}: React.ComponentProps<typeof DialogPrimitive.Overlay>) {
  return (
    <DialogPrimitive.Overlay
      className={cn(
        "ui-dialog-overlay fixed inset-0 z-50 bg-black/72 backdrop-blur-sm",
        className,
      )}
      {...props}
    />
  );
}

function DialogContent({
  className,
  children,
  showCloseButton = true,
  onPointerDownOutside,
  ...props
}: React.ComponentProps<typeof DialogPrimitive.Content> & {
  showCloseButton?: boolean;
}) {
  const { t } = useTranslation();
  return (
    <DialogPortal>
      <DialogOverlay />
      <DialogPrimitive.Content
        onPointerDownOutside={(event) => {
          // A toast or server recovery overlay sits above the dialog.
          // Interacting with either should leave the dialog open.
          const target = event.target;
          if (
            target instanceof Element &&
            target.closest("[data-notice-host], [data-global-overlay]")
          )
            event.preventDefault();
          onPointerDownOutside?.(event);
        }}
        className={cn(
          "ui-dialog-shell fixed left-[50%] top-[50%] z-50 grid w-[calc(100%-1rem)] max-w-lg translate-x-[-50%] translate-y-[-50%] gap-4 p-6",
          className,
        )}
        {...props}
      >
        {children}
        {showCloseButton && (
          <DialogPrimitive.Close
            data-slot="dialog-close"
            className="absolute right-3 top-3 z-10 flex size-10 items-center justify-center rounded-(--radius-control) border border-border/70 bg-background/90 text-muted-foreground shadow-sm backdrop-blur-sm transition-colors hover:bg-accent hover:text-accent-foreground focus:outline-none focus:ring-2 focus:ring-ring focus:ring-offset-2 disabled:pointer-events-none sm:right-4 sm:top-4 sm:size-8"
          >
            <X className="h-4 w-4" />
            <span className="sr-only">{t("common.close", "Close")}</span>
          </DialogPrimitive.Close>
        )}
      </DialogPrimitive.Content>
    </DialogPortal>
  );
}

const DialogHeader = ({
  className,
  ...props
}: React.HTMLAttributes<HTMLDivElement>) => (
  <div
    className={cn(
      "flex flex-col space-y-1.5 text-left",
      className,
      "min-w-0 pr-14",
    )}
    {...props}
  />
);

function DialogTitle({
  className,
  ...props
}: React.ComponentProps<typeof DialogPrimitive.Title>) {
  return (
    <DialogPrimitive.Title
      className={cn("ui-title text-lg leading-snug", className)}
      {...props}
    />
  );
}

function DialogDescription({
  className,
  ...props
}: React.ComponentProps<typeof DialogPrimitive.Description>) {
  return (
    <DialogPrimitive.Description
      className={cn("text-sm text-muted-foreground", className)}
      {...props}
    />
  );
}

export {
  Dialog,
  DialogContent,
  DialogHeader,
  DialogTitle,
  DialogDescription,
  DialogClose,
};
